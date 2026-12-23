const enc = new TextEncoder();
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  }
});
const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const b64u = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const unb64u = value => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const randomToken = (bytes = 32) => b64u(crypto.getRandomValues(new Uint8Array(bytes)));
const sha256 = async value => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value))), x => x.toString(16).padStart(2, "0")).join("");
const validProduct = value => typeof value === "string" && /^[A-Z0-9_-]{3,40}$/.test(value);
const validUsername = value => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{2,31}$/.test(value);
const normalizeUsername = value => String(value || "").trim().toLowerCase();
const validPassword = value => typeof value === "string" && value.length >= 12 && value.length <= 128;
const roles = new Set(["owner", "editor", "viewer"]);

async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}
async function verifyCloudToken(env, token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || token.length > 8192) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(unb64u(parts[0])));
    const privateJwk = JSON.parse(env.LICENSE_SIGNING_PRIVATE_JWK);
    const publicJwk = { kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y, ext: true, key_ops: ["verify"] };
    const key = await crypto.subtle.importKey("jwk", publicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, unb64u(parts[1]), enc.encode(parts[0]));
    if (!valid || claims.kind !== "cloud" || claims.scope !== "license" || !validProduct(claims.product) ||
        typeof claims.access !== "string" || typeof claims.install !== "string" ||
        !claims.exp || Date.parse(claims.exp) <= Date.now()) return null;
    return claims;
  } catch { return null; }
}
async function hashPassword(password, saltValue) {
  const salt = saltValue ? unb64u(saltValue) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 210000 }, key, 256);
  return { salt: b64u(salt), hash: b64u(bits), scheme: "pbkdf2-sha256-210k-v1" };
}
async function verifyPassword(password, user) {
  if (user.password_scheme !== "pbkdf2-sha256-210k-v1") return false;
  const computed = await hashPassword(password, user.password_salt);
  if (computed.hash.length !== user.password_hash.length) return false;
  let diff = 0;
  for (let i = 0; i < computed.hash.length; i++) diff |= computed.hash.charCodeAt(i) ^ user.password_hash.charCodeAt(i);
  return diff === 0;
}
async function licenseContext(env, claims) {
  const row = await env.DB.prepare(`
    SELECT l.id AS licenseId, l.product_id AS productId, l.status AS licenseStatus,
      l.paid_confirmed AS paidConfirmed, l.license_mode AS licenseMode, l.expires_at AS licenseExpires,
      l.cloud_enabled AS licenseCloudEnabled, p.status AS productStatus,
      cp.cloud_enabled AS policyCloudEnabled, cp.collaboration_enabled AS collaborationEnabled,
      cp.workspace_enabled AS workspaceEnabled, cp.max_users AS maxUsers
    FROM licenses l
    JOIN products p ON p.product_id=l.product_id
    JOIN product_cloud_policies cp ON cp.product_id=l.product_id
    WHERE l.id=? AND l.product_id=?
      AND l.product_id NOT IN (SELECT product_id FROM deleted_products)
  `).bind(claims.access, claims.product).first();
  if (!row || row.productStatus !== "active" || row.licenseStatus !== "active" ||
      row.paidConfirmed !== 1 || row.licenseMode !== "collaborative" || row.licenseCloudEnabled !== 1 ||
      row.policyCloudEnabled !== 1 || row.collaborationEnabled !== 1 ||
      row.workspaceEnabled !== 1 ||
      (row.licenseExpires && Date.parse(row.licenseExpires) <= Date.now())) return null;
  const activation = await env.DB.prepare(
    "SELECT id FROM activations WHERE license_id=? AND installation_hash=?"
  ).bind(row.licenseId, claims.install).first();
  return activation ? row : null;
}
async function sessionContext(env, token) {
  if (!token || token.length > 256) return null;
  const tokenHash = await sha256(token);
  const row = await env.DB.prepare(`
    SELECT s.id AS sessionId, s.workspace_id AS workspaceId, s.user_id AS userId,
      s.installation_hash AS installationHash, w.product_id AS productId,
      w.license_id AS licenseId, w.status AS workspaceStatus,
      u.email_normalized AS username, u.display_name AS displayName, u.status AS userStatus,
      m.role AS role, m.status AS membershipStatus,
      l.status AS licenseStatus, l.paid_confirmed AS paidConfirmed, l.license_mode AS licenseMode,
      l.expires_at AS licenseExpires, l.cloud_enabled AS licenseCloudEnabled,
      p.status AS productStatus, cp.cloud_enabled AS policyCloudEnabled,
      cp.collaboration_enabled AS collaborationEnabled, cp.workspace_enabled AS workspaceEnabled
    FROM workspace_sessions s
    JOIN workspaces w ON w.id=s.workspace_id
    JOIN workspace_users u ON u.id=s.user_id AND u.workspace_id=s.workspace_id
    JOIN workspace_memberships m ON m.workspace_id=s.workspace_id AND m.user_id=s.user_id
    JOIN licenses l ON l.id=w.license_id AND l.product_id=w.product_id
    JOIN products p ON p.product_id=w.product_id
    JOIN product_cloud_policies cp ON cp.product_id=w.product_id
    WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>?
  `).bind(tokenHash, now()).first();
  if (!row || !roles.has(row.role) || row.workspaceStatus !== "active" || row.userStatus !== "active" ||
      row.membershipStatus !== "active" || row.licenseStatus !== "active" || row.licenseMode !== "collaborative" ||
      row.paidConfirmed !== 1 || row.licenseCloudEnabled !== 1 ||
      row.productStatus !== "active" || row.policyCloudEnabled !== 1 ||
      row.collaborationEnabled !== 1 || row.workspaceEnabled !== 1 ||
      (row.licenseExpires && Date.parse(row.licenseExpires) <= Date.now())) return null;
  const activation = await env.DB.prepare(
    "SELECT id FROM activations WHERE license_id=? AND installation_hash=?"
  ).bind(row.licenseId, row.installationHash).first();
  if (!activation) return null;
  await env.DB.prepare("UPDATE workspace_sessions SET last_seen_at=? WHERE id=?").bind(now(), row.sessionId).run();
  return row;
}
async function sessionFromRequest(req, env) {
  const match = (req.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/i);
  return match ? sessionContext(env, match[1]) : null;
}
async function audit(env, ctx, action, entityType, entityId = null, metadata = {}) {
  await env.DB.prepare(`
    INSERT INTO workspace_audit_log(id,workspace_id,actor_user_id,action,entity_type,entity_id,metadata_json,created_at)
    VALUES(?,?,?,?,?,?,?,?)
  `).bind(uuid(), ctx.workspaceId, ctx.userId, action, entityType, entityId, JSON.stringify(metadata), now()).run();
}
async function createSession(env, workspaceId, userId, installationHash) {
  const token = randomToken(40), timestamp = now();
  const expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
  await env.DB.prepare(`
    INSERT INTO workspace_sessions(id,workspace_id,user_id,installation_hash,token_hash,created_at,expires_at,last_seen_at)
    VALUES(?,?,?,?,?,?,?,?)
  `).bind(uuid(), workspaceId, userId, installationHash, await sha256(token), timestamp, expiresAt, timestamp).run();
  return { token, expiresAt };
}
async function bootstrap(req, env) {
  const data = await readJson(req);
  if (!data) return json({ error: "JSON invalide." }, 400);
  const claims = await verifyCloudToken(env, (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, ""));
  if (!claims) return json({ error: "Jeton Cloud de licence invalide ou expiré." }, 401);
  const rights = await licenseContext(env, claims);
  if (!rights) return json({ error: "La licence ne permet pas la collaboration ou l’espace partagé." }, 403);
  const workspaceName = String(data.workspaceName || "").trim();
  const displayName = String(data.ownerName || "").trim();
  const username = normalizeUsername(data.username);
  const password = data.password;
  if (workspaceName.length < 2 || workspaceName.length > 100 || displayName.length < 2 ||
      displayName.length > 100 || !validUsername(username) || !validPassword(password))
    return json({ error: "Nom d’espace, nom du propriétaire, identifiant de 3 à 32 caractères et mot de passe de 12 à 128 caractères requis." }, 400);
  const existing = await env.DB.prepare("SELECT id FROM workspaces WHERE product_id=? AND license_id=?")
    .bind(rights.productId, rights.licenseId).first();
  if (existing) return json({ error: "Un espace existe déjà pour cette licence. Connectez-vous avec un compte utilisateur." }, 409);
  const workspaceId = uuid(), userId = uuid(), timestamp = now();
  const passwordData = await hashPassword(password);
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO workspaces(id,product_id,license_id,name,status,created_at,updated_at) VALUES(?,?,?,?,'active',?,?)")
        .bind(workspaceId, rights.productId, rights.licenseId, workspaceName, timestamp, timestamp),
      env.DB.prepare("INSERT INTO workspace_users(id,workspace_id,email_normalized,display_name,password_hash,password_scheme,password_salt,status,created_at) VALUES(?,?,?,?,?,? ,?,'active',?)")
        .bind(userId, workspaceId, username, displayName, passwordData.hash, passwordData.scheme, passwordData.salt, timestamp),
      env.DB.prepare("INSERT INTO workspace_memberships(workspace_id,user_id,role,status,created_at,updated_at) VALUES(?,?,'owner','active',?,?)")
        .bind(workspaceId, userId, timestamp, timestamp),
      env.DB.prepare("INSERT INTO workspace_audit_log(id,workspace_id,actor_user_id,action,entity_type,entity_id,metadata_json,created_at) VALUES(?,?,?,'workspace.created','workspace',?,'{}',?)")
        .bind(uuid(), workspaceId, userId, workspaceId, timestamp)
    ]);
  } catch {
    return json({ error: "Création impossible : un espace ou un compte existe déjà pour cette licence." }, 409);
  }
  const session = await createSession(env, workspaceId, userId, claims.install);
  return json({ ok: true, workspace: { id: workspaceId, name: workspaceName }, user: { id: userId, username, displayName, role: "owner" }, session }, 201);
}
async function login(req, env) {
  const data = await readJson(req);
  if (!data) return json({ error: "JSON invalide." }, 400);
  const authToken = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const claims = await verifyCloudToken(env, authToken);
  let workspace, installationHash;
  if (claims) {
    const rights = await licenseContext(env, claims);
    if (!rights) return json({ error: "La licence ne permet pas la collaboration." }, 403);
    workspace = await env.DB.prepare("SELECT id,name FROM workspaces WHERE product_id=? AND license_id=? AND status='active'")
      .bind(rights.productId, rights.licenseId).first();
    installationHash = claims.install;
  } else {
    const workspaceId = String(data.workspaceId || "").trim();
    const installationId = String(data.installationId || "").trim();
    if (!/^[A-Za-z0-9-]{16,120}$/.test(installationId) || !/^[A-Za-z0-9-]{1,80}$/.test(workspaceId))
      return json({ error: "Espace ou appareil non reconnu. Rejoignez d’abord l’organisation avec une invitation." }, 400);
    installationHash = await sha256(installationId);
    workspace = await env.DB.prepare(`
      SELECT w.id,w.name,w.license_id AS licenseId
      FROM workspaces w
      JOIN licenses l ON l.id=w.license_id AND l.product_id=w.product_id
      JOIN products p ON p.product_id=w.product_id
      JOIN product_cloud_policies cp ON cp.product_id=w.product_id
      WHERE w.id=? AND w.status='active' AND l.status='active' AND l.paid_confirmed=1
        AND l.license_mode='collaborative' AND l.cloud_enabled=1 AND (l.expires_at IS NULL OR l.expires_at>?)
        AND p.status='active' AND cp.cloud_enabled=1 AND cp.collaboration_enabled=1 AND cp.workspace_enabled=1
    `).bind(workspaceId, now()).first();
    if (!workspace) return json({ error: "Espace introuvable ou droits de licence inactifs." }, 403);
    const activation = await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?")
      .bind(workspace.licenseId, installationHash).first();
    if (!activation) return json({ error: "Cet appareil n’a pas été autorisé par une invitation de l’organisation." }, 403);
  }
  if (!workspace) return json({ error: "Aucun espace partagé n’est encore initialisé." }, 404);
  const username = normalizeUsername(data.username);
  if (!validUsername(username) || typeof data.password !== "string" || data.password.length > 128)
    return json({ error: "Identifiant ou mot de passe invalide." }, 400);
  const usernameHash = await sha256(username), timestamp = now();
  const limit = await env.DB.prepare("SELECT failed_attempts AS failedAttempts,window_started_at AS windowStartedAt,locked_until AS lockedUntil FROM workspace_login_limits WHERE workspace_id=? AND email_hash=?")
    .bind(workspace.id, usernameHash).first();
  if (limit?.lockedUntil && Date.parse(limit.lockedUntil) > Date.now())
    return json({ error: "Trop de tentatives. Réessayez dans 15 minutes." }, 429);
  const user = await env.DB.prepare(`
    SELECT u.id,u.password_hash AS passwordHash,u.password_scheme AS passwordScheme,
      u.password_salt AS passwordSalt,u.display_name AS displayName,u.status,
      m.role,m.status AS membershipStatus
    FROM workspace_users u JOIN workspace_memberships m
      ON m.workspace_id=u.workspace_id AND m.user_id=u.id
    WHERE u.workspace_id=? AND u.email_normalized=?
  `).bind(workspace.id, username).first();
  const passwordOk = user && user.status === "active" && user.membershipStatus === "active" &&
    await verifyPassword(data.password, { password_hash: user.passwordHash, password_scheme: user.passwordScheme, password_salt: user.passwordSalt });
  if (!passwordOk) {
    const withinWindow = limit?.windowStartedAt && Date.now() - Date.parse(limit.windowStartedAt) < 15 * 60000;
    const attempts = withinWindow ? Number(limit.failedAttempts || 0) + 1 : 1;
    const windowStartedAt = withinWindow ? limit.windowStartedAt : timestamp;
    const lockedUntil = attempts >= 5 ? new Date(Date.now() + 15 * 60000).toISOString() : null;
    await env.DB.prepare("INSERT INTO workspace_login_limits(workspace_id,email_hash,window_started_at,failed_attempts,locked_until,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(workspace_id,email_hash) DO UPDATE SET window_started_at=excluded.window_started_at,failed_attempts=excluded.failed_attempts,locked_until=excluded.locked_until,updated_at=excluded.updated_at")
      .bind(workspace.id, usernameHash, windowStartedAt, attempts, lockedUntil, timestamp).run();
    return json({ error: "Nom d’utilisateur ou mot de passe incorrect, ou compte désactivé." }, lockedUntil ? 429 : 401);
  }
  await env.DB.prepare("DELETE FROM workspace_login_limits WHERE workspace_id=? AND email_hash=?").bind(workspace.id, usernameHash).run();
  await env.DB.prepare("UPDATE workspace_users SET last_login_at=? WHERE id=?").bind(now(), user.id).run();
  const session = await createSession(env, workspace.id, user.id, installationHash);
  return json({ ok: true, workspace: { id: workspace.id, name: workspace.name }, user: { id: user.id, username, displayName: user.displayName, role: user.role }, session });
}
async function acceptInvitation(req, env) {
  const data = await readJson(req);
  if (!data) return json({ error: "JSON invalide." }, 400);
  const invitationToken = String(data.invitationToken || "");
  const installationId = String(data.installationId || "").trim();
  const username = normalizeUsername(data.username);
  if (invitationToken.length < 32 || invitationToken.length > 256 || !/^[A-Za-z0-9-]{16,120}$/.test(installationId) ||
      !validUsername(username) || !validPassword(data.password) ||
      String(data.displayName || "").trim().length < 2 || String(data.displayName || "").trim().length > 100)
    return json({ error: "Invitation, appareil, identifiant valide, nom et mot de passe requis." }, 400);
  const invitation = await env.DB.prepare(`
    SELECT i.id,i.workspace_id AS workspaceId,i.role,i.expires_at AS expiresAt,
      w.product_id AS productId,w.license_id AS licenseId,w.name AS workspaceName,w.status AS workspaceStatus
    FROM workspace_invitations i JOIN workspaces w ON w.id=i.workspace_id
    WHERE i.token_hash=? AND i.status='pending'
  `).bind(await sha256(invitationToken)).first();
  if (!invitation || Date.parse(invitation.expiresAt) <= Date.now()) return json({ error: "Invitation invalide ou expirée." }, 410);
  if (invitation.workspaceStatus !== "active") return json({ error: "Cet espace de travail est suspendu." }, 403);
  const product = await env.DB.prepare(`
    SELECT l.status AS licenseStatus,l.paid_confirmed AS paidConfirmed,l.license_mode AS licenseMode,l.expires_at AS licenseExpires,
      l.cloud_enabled AS licenseCloudEnabled,p.status AS productStatus,
      cp.cloud_enabled AS policyCloudEnabled,cp.collaboration_enabled AS collaborationEnabled,
      cp.workspace_enabled AS workspaceEnabled,cp.max_users AS maxUsers,
      l.max_devices AS licenseMaxDevices,cp.max_devices AS policyMaxDevices
    FROM licenses l JOIN products p ON p.product_id=l.product_id
    JOIN product_cloud_policies cp ON cp.product_id=l.product_id
    WHERE l.id=? AND l.product_id=?
  `).bind(invitation.licenseId, invitation.productId).first();
  if (!product || product.licenseStatus !== "active" || product.paidConfirmed !== 1 ||
      product.licenseMode !== "collaborative" || product.licenseCloudEnabled !== 1 || product.productStatus !== "active" ||
      product.policyCloudEnabled !== 1 || product.collaborationEnabled !== 1 || product.workspaceEnabled !== 1 ||
      (product.licenseExpires && Date.parse(product.licenseExpires) <= Date.now()))
    return json({ error: "Licence ou droits de collaboration inactifs." }, 403);
  const userId = uuid(), timestamp = now(), passwordData = await hashPassword(data.password);
  const invitationHash = await sha256(invitationToken), installationHash = await sha256(installationId);
  const sessionToken = randomToken(40), sessionExpiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
  const sessionId = uuid(), sessionTokenHash = await sha256(sessionToken);
  let accepted;
  try {
    // Device authorization, seat reservation, user creation and session issuance
    // are committed together. Invitees never need the organisation licence code.
    accepted = await env.DB.batch([
      env.DB.prepare(`
        INSERT OR IGNORE INTO activations(license_id,installation_hash,activated_at,last_seen)
        SELECT w.license_id,?,?,?
        FROM workspaces w
        JOIN licenses l ON l.id=w.license_id AND l.product_id=w.product_id
        JOIN product_cloud_policies cp ON cp.product_id=w.product_id
        WHERE w.id=? AND w.status='active' AND l.license_mode='collaborative'
          AND NOT EXISTS (SELECT 1 FROM workspace_users u WHERE u.workspace_id=w.id AND u.email_normalized=?)
          AND EXISTS (SELECT 1 FROM workspace_invitations i WHERE i.id=? AND i.workspace_id=w.id
            AND i.token_hash=? AND i.status='pending' AND i.expires_at>?)
          AND (EXISTS (SELECT 1 FROM activations a WHERE a.license_id=w.license_id AND a.installation_hash=?)
            OR (SELECT COUNT(*) FROM activations a WHERE a.license_id=w.license_id) < MIN(l.max_devices,cp.max_devices))
      `).bind(installationHash, timestamp, timestamp, invitation.workspaceId, username, invitation.id, invitationHash, timestamp, installationHash),
      env.DB.prepare(`
        INSERT INTO workspace_users(id,workspace_id,email_normalized,display_name,password_hash,password_scheme,password_salt,status,created_at)
        SELECT ?,i.workspace_id,?,?,?,?,?, 'active',?
        FROM workspace_invitations i
        JOIN workspaces w ON w.id=i.workspace_id
        JOIN licenses l ON l.id=w.license_id AND l.product_id=w.product_id
        JOIN products p ON p.product_id=w.product_id
        JOIN product_cloud_policies cp ON cp.product_id=w.product_id
        WHERE i.id=? AND i.token_hash=? AND i.status='pending' AND i.expires_at>?
          AND w.status='active' AND l.status='active' AND l.paid_confirmed=1
          AND l.license_mode='collaborative' AND l.cloud_enabled=1 AND p.status='active' AND cp.cloud_enabled=1
          AND cp.collaboration_enabled=1 AND cp.workspace_enabled=1
          AND (l.expires_at IS NULL OR l.expires_at>?)
          AND EXISTS (SELECT 1 FROM activations a WHERE a.license_id=w.license_id AND a.installation_hash=?)
          AND (
            (SELECT COUNT(*) FROM workspace_users WHERE workspace_id=i.workspace_id AND status IN ('active','invited')) +
            (SELECT COUNT(*) FROM workspace_invitations WHERE workspace_id=i.workspace_id AND status='pending' AND expires_at>?)
          ) <= cp.max_users
      `).bind(userId, username, String(data.displayName).trim(), passwordData.hash, passwordData.scheme, passwordData.salt, timestamp,
        invitation.id, invitationHash, timestamp, timestamp, installationHash, timestamp),
      env.DB.prepare(`
        INSERT INTO workspace_memberships(workspace_id,user_id,role,status,created_at,updated_at)
        SELECT i.workspace_id,?,i.role,'active',?,?
        FROM workspace_invitations i
        WHERE i.id=? AND i.status='pending'
          AND EXISTS (SELECT 1 FROM workspace_users u WHERE u.id=? AND u.workspace_id=i.workspace_id)
      `).bind(userId, timestamp, timestamp, invitation.id, userId),
      env.DB.prepare(`
        UPDATE workspace_invitations SET status='accepted',accepted_at=?
        WHERE id=? AND status='pending'
          AND EXISTS (SELECT 1 FROM workspace_users u WHERE u.id=? AND u.workspace_id=workspace_invitations.workspace_id)
      `).bind(timestamp, invitation.id, userId),
      env.DB.prepare(`
        INSERT INTO workspace_audit_log(id,workspace_id,actor_user_id,action,entity_type,entity_id,metadata_json,created_at)
        SELECT ?,?,?,'invitation.accepted','user',?,?,?
        WHERE EXISTS (SELECT 1 FROM workspace_users WHERE id=? AND workspace_id=?)
      `).bind(uuid(), invitation.workspaceId, userId, userId, JSON.stringify({ username, role: invitation.role, installationHash }), timestamp, userId, invitation.workspaceId),
      env.DB.prepare(`
        INSERT INTO workspace_sessions(id,workspace_id,user_id,installation_hash,token_hash,created_at,expires_at,last_seen_at)
        SELECT ?,?,?,?,?,?,?,?
        WHERE EXISTS (SELECT 1 FROM workspace_memberships WHERE workspace_id=? AND user_id=? AND status='active')
          AND EXISTS (SELECT 1 FROM activations WHERE license_id=? AND installation_hash=?)
      `).bind(sessionId, invitation.workspaceId, userId, installationHash, sessionTokenHash, timestamp, sessionExpiresAt, timestamp,
        invitation.workspaceId, userId, invitation.licenseId, installationHash)
    ]);
  } catch { return json({ error: "Invitation déjà utilisée, compte existant ou siège/appareil indisponible." }, 409); }
  if (!(accepted?.[1]?.meta?.changes > 0) || !(accepted?.[2]?.meta?.changes > 0) ||
      !(accepted?.[3]?.meta?.changes > 0) || !(accepted?.[5]?.meta?.changes > 0))
    return json({ error: "Invitation déjà utilisée, nombre maximal d’utilisateurs ou d’appareils atteint." }, 409);
  return json({
    ok: true,
    workspace: { id: invitation.workspaceId, name: invitation.workspaceName },
    user: { id: userId, username, displayName: String(data.displayName).trim(), role: invitation.role },
    session: { token: sessionToken, expiresAt: sessionExpiresAt }
  }, 201);
}
async function createInvitation(req, env, ctx) {
  if (ctx.role !== "owner") return json({ error: "Droits du propriétaire requis." }, 403);
  const data = await readJson(req);
  if (!data) return json({ error: "JSON invalide." }, 400);
  const role = String(data.role || "viewer");
  if (!new Set(["editor", "viewer"]).has(role))
    return json({ error: "Rôle invalide : choisissez Editor ou Viewer." }, 400);
  await env.DB.prepare("UPDATE workspace_invitations SET status='expired' WHERE workspace_id=? AND status='pending' AND expires_at<=?")
    .bind(ctx.workspaceId, now()).run();
  const invitationToken = randomToken(32), invitationId = uuid(), timestamp = now();
  // Reuse the legacy NOT NULL column as a non-identifying invitation reservation key.
  const invitationKey = "invite-" + invitationId + "@local.invalid";
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  let inserted;
  try {
    inserted = await env.DB.prepare(`
      INSERT INTO workspace_invitations(id,workspace_id,email_normalized,role,token_hash,status,expires_at,created_by,created_at)
      SELECT ?,?,?,?,?, 'pending',?,?,?
      WHERE
        (SELECT COUNT(*) FROM workspace_users WHERE workspace_id=? AND status IN ('active','invited')) +
        (SELECT COUNT(*) FROM workspace_invitations WHERE workspace_id=? AND status='pending' AND expires_at>?) <
        (SELECT max_users FROM product_cloud_policies WHERE product_id=?)
    `).bind(invitationId, ctx.workspaceId, invitationKey, role, await sha256(invitationToken), expiresAt, ctx.userId, timestamp,
      ctx.workspaceId, ctx.workspaceId, timestamp, ctx.productId).run();
  } catch {
    return json({ error: "Une invitation identique existe déjà ou la réservation du siège a échoué." }, 409);
  }
  if (!(inserted.meta?.changes > 0)) return json({ error: "Nombre maximal d’utilisateurs atteint." }, 409);
  await audit(env, ctx, "invitation.created", "invitation", invitationId, { role, delivery: ["copy_code", "qr_code"] });
  // The calling application must deliver this one-time token through its own trusted channel.
  return json({ ok: true, invitation: { id: invitationId, role, expiresAt, invitationToken, delivery: ["copy_code", "qr_code"] } }, 201);
}
async function manageUsers(req, env, ctx, url, path) {
  if (ctx.role !== "owner") return json({ error: "Droits du propriétaire requis." }, 403);
  if (path === "/v1/workspace/users" && req.method === "GET") {
    const rows = await env.DB.prepare(`
      SELECT u.id,u.email_normalized AS username,u.display_name AS displayName,
        u.status AS userStatus,m.role,m.status AS membershipStatus,
        u.created_at AS createdAt,u.last_login_at AS lastLoginAt
      FROM workspace_users u
      JOIN workspace_memberships m ON m.workspace_id=u.workspace_id AND m.user_id=u.id
      WHERE u.workspace_id=?
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'editor' THEN 1 WHEN 'viewer' THEN 2 ELSE 3 END,
        u.display_name COLLATE NOCASE
    `).bind(ctx.workspaceId).all();
    return json({ users: rows.results || [] });
  }
  const userPathPrefix = "/v1/workspace/users/";
  const targetId = path.startsWith(userPathPrefix) ? path.slice(userPathPrefix.length) : "";
  if (!/^[A-Za-z0-9-]{1,80}$/.test(targetId) || req.method !== "PATCH")
    return json({ error: "Route ou méthode utilisateurs inconnue." }, 404);
  const data = await readJson(req);
  if (!data || (!Object.hasOwn(data, "role") && !Object.hasOwn(data, "status")))
    return json({ error: "Un rôle ou un état valide est requis." }, 400);
  const target = await env.DB.prepare(`
    SELECT u.id,u.status AS userStatus,m.role,m.status AS membershipStatus
    FROM workspace_users u
    JOIN workspace_memberships m ON m.workspace_id=u.workspace_id AND m.user_id=u.id
    WHERE u.workspace_id=? AND u.id=?
  `).bind(ctx.workspaceId, targetId).first();
  if (!target) return json({ error: "Utilisateur introuvable dans cet espace." }, 404);
  if (target.role === "owner") return json({ error: "Le propriétaire ne peut pas être modifié par cette route." }, 409);
  const nextRole = Object.hasOwn(data, "role") ? String(data.role) : target.role;
  const nextStatus = Object.hasOwn(data, "status") ? String(data.status) : target.membershipStatus;
  const allowedRoles = new Set(["editor", "viewer"]);
  if (!allowedRoles.has(nextRole) || !["active", "suspended", "revoked"].includes(nextStatus))
    return json({ error: "Rôle ou état non autorisé." }, 400);
  const userStatus = nextStatus === "active" ? "active" : nextStatus === "suspended" ? "suspended" : "disabled";
  const timestamp = now();
  await env.DB.batch([
    env.DB.prepare("UPDATE workspace_memberships SET role=?,status=?,updated_at=? WHERE workspace_id=? AND user_id=?")
      .bind(nextRole, nextStatus, timestamp, ctx.workspaceId, targetId),
    env.DB.prepare("UPDATE workspace_users SET status=? WHERE workspace_id=? AND id=?")
      .bind(userStatus, ctx.workspaceId, targetId),
    env.DB.prepare("UPDATE workspace_sessions SET revoked_at=? WHERE workspace_id=? AND user_id=? AND revoked_at IS NULL")
      .bind(timestamp, ctx.workspaceId, targetId),
    env.DB.prepare("INSERT INTO workspace_audit_log(id,workspace_id,actor_user_id,action,entity_type,entity_id,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .bind(uuid(), ctx.workspaceId, ctx.userId, "user.updated", "user", targetId, JSON.stringify({ role: nextRole, status: nextStatus }), timestamp)
  ]);
  return json({ ok: true, user: { id: targetId, role: nextRole, status: nextStatus }, sessionsRevoked: true });
}
async function listAudit(req, env, ctx, url) {
  if (ctx.role !== "owner") return json({ error: "Droits du propriétaire requis." }, 403);
  const rawLimit = Number(url.searchParams.get("limit") || 50);
  const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(rawLimit, 100)) : 50;
  const rows = await env.DB.prepare(`
    SELECT id,actor_user_id AS actorUserId,action,entity_type AS entityType,
      entity_id AS entityId,metadata_json AS metadata,created_at AS createdAt
    FROM workspace_audit_log WHERE workspace_id=?
    ORDER BY created_at DESC LIMIT ?
  `).bind(ctx.workspaceId, limit).all();
  return json({ events: (rows.results || []).map(row => ({
    ...row, metadata: (() => { try { return JSON.parse(row.metadata); } catch { return {}; } })()
  })) });
}
async function snapshots(req, env, ctx, url) {
  const resource = String(url.searchParams.get("resource") || "default");
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(resource)) return json({ error: "Identifiant de ressource invalide." }, 400);
  const read = async () => {
    const row = await env.DB.prepare("SELECT revision,payload,updated_at AS updatedAt,updated_by AS updatedBy FROM workspace_snapshots WHERE workspace_id=? AND resource=?")
      .bind(ctx.workspaceId, resource).first();
    return row ? { resource, revision: row.revision, snapshot: JSON.parse(row.payload), updatedAt: row.updatedAt, updatedBy: row.updatedBy }
      : { resource, revision: 0, snapshot: null };
  };
  if (req.method === "GET") return json(await read());
  if (req.method !== "PUT") return json({ error: "Méthode non prise en charge." }, 405);
  if (ctx.role === "viewer") return json({ error: "Droits de lecture seule." }, 403);
  const data = await readJson(req);
  if (!data || !Number.isInteger(data.expectedRevision) || data.expectedRevision < 0 ||
      !data.snapshot || typeof data.snapshot !== "object" || Array.isArray(data.snapshot))
    return json({ error: "Révision et instantané JSON valides requis." }, 400);
  const payload = JSON.stringify(data.snapshot);
  if (enc.encode(payload).byteLength > 1000000) return json({ error: "L’instantané dépasse 1 Mo." }, 413);
  const current = await read();
  if (current.revision !== data.expectedRevision) return json({ conflict: true, ...current }, 409);
  const revision = current.revision + 1, timestamp = now();
  const result = current.revision === 0
    ? await env.DB.prepare("INSERT OR IGNORE INTO workspace_snapshots(workspace_id,resource,revision,payload,updated_by,updated_at) VALUES(?,?,?, ?,?,?)")
      .bind(ctx.workspaceId, resource, revision, payload, ctx.userId, timestamp).run()
    : await env.DB.prepare("UPDATE workspace_snapshots SET revision=?,payload=?,updated_by=?,updated_at=? WHERE workspace_id=? AND resource=? AND revision=?")
      .bind(revision, payload, ctx.userId, timestamp, ctx.workspaceId, resource, data.expectedRevision).run();
  if (!(result.meta?.changes > 0)) return json({ conflict: true, ...(await read()) }, 409);
  await audit(env, ctx, "snapshot.updated", "snapshot", resource, { revision });
  return json({ ok: true, resource, revision, updatedAt: timestamp });
}
async function workspaceRoute(req, env, url, path) {
  if (path === "/v1/workspace/bootstrap" && req.method === "POST") return bootstrap(req, env);
  if (path === "/v1/workspace/login" && req.method === "POST") return login(req, env);
  if (path === "/v1/workspace/invitations/accept" && req.method === "POST") return acceptInvitation(req, env);
  const ctx = await sessionFromRequest(req, env);
  if (!ctx) return json({ error: "Session utilisateur invalide, expirée ou révoquée." }, 401);
  if (path === "/v1/workspace/me" && req.method === "GET") {
    return json({ workspace: { id: ctx.workspaceId, productId: ctx.productId }, user: { id: ctx.userId, username: ctx.username, displayName: ctx.displayName, role: ctx.role } });
  }
  if (path === "/v1/workspace/logout" && req.method === "POST") {
    await env.DB.prepare("UPDATE workspace_sessions SET revoked_at=? WHERE id=?").bind(now(), ctx.sessionId).run();
    return json({ ok: true });
  }
  if (path === "/v1/workspace/invitations" && req.method === "POST") return createInvitation(req, env, ctx);
  if (path === "/v1/workspace/users" || path.startsWith("/v1/workspace/users/")) return manageUsers(req, env, ctx, url, path);
  if (path === "/v1/workspace/audit" && req.method === "GET") return listAudit(req, env, ctx, url);
  if (path === "/v1/workspace/snapshot" && ["GET", "PUT"].includes(req.method)) return snapshots(req, env, ctx, url);
  return json({ error: "Route workspace inconnue." }, 404);
}
export async function handleWorkspace(req, env, url) {
  const path = url.pathname.replace(/\/$/, "") || "/";
  if (req.method === "OPTIONS" && path.startsWith("/v1/workspace/")) return new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400" } });
  if (!path.startsWith("/v1/workspace/")) return null;
  try { return await workspaceRoute(req, env, url, path); }
  catch { return json({ error: "Erreur serveur workspace. Aucune donnée sensible n’a été renvoyée." }, 500); }
}
