import { r2Files, r2Usage, hasR2 } from './r2-files.js';
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-AppForge-Expected-Revision, X-AppForge-Owner-Token, X-AppForge-Installation-ID",
  "Access-Control-Max-Age": "86400",
  "Access-Control-Expose-Headers": "X-AppForge-Revision, X-AppForge-SHA256, Content-Length"
};
const enc = new TextEncoder();
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const b64u = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
const from64u = value => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
const hex = bytes => [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, "0")).join("");
async function digest(value) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(value))); }
function safeEqual(a, b) { if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false; let diff = 0; for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i); return diff === 0; }
function codeValue() { const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; const bytes = crypto.getRandomValues(new Uint8Array(20)); let out = ""; for (const byte of bytes) out += alphabet[byte & 31]; return `APF-${out.match(/.{1,5}/g).join("-")}`; }
async function body(req) { try { return await req.json(); } catch { const err = new Error("JSON invalide."); err.status = 400; throw err; } }
function validId(v) { return typeof v === "string" && /^[A-Z0-9_-]{3,40}$/.test(v); }
async function signedToken(env, data) {
  const payload = b64u(enc.encode(JSON.stringify(data)));
  const jwk = JSON.parse(env.LICENSE_SIGNING_PRIVATE_JWK);
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(payload));
  return `${payload}.${b64u(signature)}`;
}
async function verifySignedToken(env, token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 2 || token.length > 8192) throw new Error("token");
  const claims = JSON.parse(new TextDecoder().decode(from64u(parts[0])));
  const key = await crypto.subtle.importKey("jwk", await publicKey(env), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, from64u(parts[1]), enc.encode(parts[0]))) throw new Error("signature");
  if (claims.exp && Date.parse(claims.exp) <= Date.now()) throw new Error("expired");
  return claims;
}
async function cloudRights(env, productId, accessId, scope) {
  let productPolicy;
  try {
    productPolicy = await env.DB.prepare("SELECT cloud_enabled FROM product_cloud_policies WHERE product_id=?").bind(productId).first();
  } catch {
    // A missing/unavailable policy table must never fall back to legacy license-only access.
    return { enabled: false, maxBytes: 0, requestsDay: 0, expiresAt: null, reason: "product_policy_unavailable" };
  }
  if (!productPolicy) return { enabled: false, maxBytes: 0, requestsDay: 0, expiresAt: null, reason: "product_policy_missing" };
  if (productPolicy.cloud_enabled !== 1) return { enabled: false, maxBytes: 0, requestsDay: 0, expiresAt: null, reason: "product_cloud_disabled" };
  if(scope==='trial'){const trial=await env.DB.prepare("SELECT expires_at FROM trials WHERE product_id=? AND installation_hash=?").bind(productId,accessId.slice(6)).first();return {enabled:!!trial&&Date.parse(trial.expires_at)>Date.now(),maxBytes:5242880,requestsDay:1000,expiresAt:trial?.expires_at||null};}
  const row=await env.DB.prepare("SELECT cloud_enabled,cloud_quota_bytes,cloud_requests_day,expires_at,status,paid_confirmed FROM licenses WHERE id=? AND product_id=?").bind(accessId,productId).first();
  return {enabled:!!row&&row.cloud_enabled===1&&row.status==='active'&&!!row.paid_confirmed&&(!row.expires_at||Date.parse(row.expires_at)>Date.now()),maxBytes:row?.cloud_quota_bytes||0,requestsDay:row?.cloud_requests_day||0,expiresAt:row?.expires_at||null};
}
async function consumeCloudRequest(env, productId, accessId, limit) {
  const day=new Date().toISOString().slice(0,10);
  const row=await env.DB.prepare("INSERT INTO cloud_usage_daily(access_id,product_id,day,requests) VALUES(?,?,?,1) ON CONFLICT(access_id,product_id,day) DO UPDATE SET requests=requests+1 WHERE requests<? RETURNING requests").bind(accessId,productId,day,limit).first();
  return !!row;
}
async function issueCloudToken(env, productId, accessId, installationHash, scope = "license") {
  const rights=await cloudRights(env,productId,accessId,scope);
  if(!rights.enabled)return {enabled:false};
  const expiresAt = new Date(Math.min(Date.now()+6*3600000,rights.expiresAt?Date.parse(rights.expiresAt):Infinity)).toISOString();
  return { enabled:true, token: await signedToken(env, { v: 1, kind: "cloud", scope, product: productId, access: accessId, install: installationHash, iat: new Date().toISOString(), exp: expiresAt }), expiresAt, maxBytes:rights.maxBytes, requestsDay:rights.requestsDay };
}
async function cloudToken(req, env) {
  const data = await body(req), productId = String(data.productId || "").trim().toUpperCase(), installationId = String(data.installationId || "").trim();
  if (!validId(productId) || installationId.length < 16 || installationId.length > 120) return json({ error: "Informations Cloud invalides." }, 400);
  const product = await env.DB.prepare("SELECT status FROM products WHERE product_id=? AND product_id NOT IN (SELECT product_id FROM deleted_products)").bind(productId).first();
  if (!product || product.status !== "active") return json({ error: "Cette application est désactivée : l’accès Cloud est suspendu." }, 403);
  let claims; try { claims = await verifySignedToken(env, data.licenseToken); } catch { return json({ error: "Preuve de licence invalide ou expirée." }, 403); }
  const install = await digest(installationId);
  if (claims.app !== productId || claims.install !== install) return json({ error: "Cette preuve ne correspond pas à cette installation." }, 403);
  if (claims.kind === "trial") {
    const trial = await env.DB.prepare("SELECT expires_at FROM trials WHERE product_id=? AND installation_hash=?").bind(productId, install).first();
    if (!trial || Date.parse(trial.expires_at) <= Date.now()) return json({ error: "La période d’essai est terminée : l’accès Cloud est suspendu." }, 403);
    const rights = await cloudRights(env, productId, `trial:${install}`, "trial");
    if (!rights.enabled) return json({ error: "Accès Cloud d’essai désactivé ou expiré." }, 403);
    if (!await consumeCloudRequest(env, productId, `trial:${install}`, rights.requestsDay)) return json({ error: "Quota journalier Cloud atteint." }, 429);
    return json({ ok: true, ...(await issueCloudToken(env, productId, `trial:${install}`, install, "trial")), offline: false });
  }
  if (typeof claims.license !== "string") return json({ error: "Cette preuve ne contient pas de licence active." }, 403);
  const license = await env.DB.prepare("SELECT status,paid_confirmed,expires_at,COALESCE(license_type,plan) AS license_type,license_mode,created_at,cloud_enabled FROM licenses WHERE id=? AND product_id=?").bind(claims.license, productId).first();
  if (!license || license.status !== "active" || !license.paid_confirmed || (license.expires_at && Date.parse(license.expires_at) <= Date.now())) return json({ error: "Licence inactive ou expirée : l’accès Cloud est suspendu." }, 403);
  const activation = await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(claims.license, install).first();
  if (!activation) return json({ error: "Cet appareil n’est plus autorisé." }, 403);
  await env.DB.prepare("UPDATE activations SET last_seen=? WHERE license_id=? AND installation_hash=?").bind(new Date().toISOString(), claims.license, install).run();
  const rights=await cloudRights(env,productId,claims.license,"license");
  if(!rights.enabled)return json({error:"Accès Cloud désactivé pour cette licence."},403);
  if(!await consumeCloudRequest(env,productId,claims.license,rights.requestsDay))return json({error:"Quota journalier Cloud atteint."},429);
  return json({ ok: true, ...(await issueCloudToken(env, productId, claims.license, install)), offline: false });
}
// Authenticated D1 and R2 quota metrics; R2 requires the private FILE_BUCKET binding and migration 0008.
async function cloudQuota(req, env) {
  let claims;
  try { claims = await verifySignedToken(env, req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "")); }
  catch { return json({ error: "Jeton Cloud invalide ou expiré." }, 401); }
  if (claims.kind !== "cloud" || !validId(claims.product) || typeof claims.access !== "string" || typeof claims.install !== "string") return json({ error: "Jeton Cloud invalide." }, 403);
  const product = await env.DB.prepare("SELECT status FROM products WHERE product_id=? AND product_id NOT IN (SELECT product_id FROM deleted_products)").bind(claims.product).first();
  if (!product || product.status !== "active") return json({ error: "Application désactivée." }, 403);
  if (claims.scope === "trial") {
    const trial = await env.DB.prepare("SELECT expires_at FROM trials WHERE product_id=? AND installation_hash=?").bind(claims.product, claims.install).first();
    if (!trial || claims.access !== `trial:${claims.install}` || Date.parse(trial.expires_at) <= Date.now()) return json({ error: "Essai expiré." }, 403);
  } else if (claims.scope === "license") {
    const license = await env.DB.prepare("SELECT status,paid_confirmed,expires_at FROM licenses WHERE id=? AND product_id=?").bind(claims.access, claims.product).first();
    if (!license || license.status !== "active" || !license.paid_confirmed || (license.expires_at && Date.parse(license.expires_at) <= Date.now())) return json({ error: "Licence inactive." }, 403);
    const activation = await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(claims.access, claims.install).first();
    if (!activation) return json({ error: "Appareil non autorisé." }, 403);
  } else return json({ error: "Portée Cloud invalide." }, 403);
  const rights = await cloudRights(env, claims.product, claims.access, claims.scope);
  if (!rights.enabled) return json({ error: "Accès Cloud désactivé." }, 403);
  if (!await consumeCloudRequest(env, claims.product, claims.access, rights.requestsDay)) return json({ error: "Quota journalier Cloud atteint." }, 429);
  const usage = await env.DB.prepare("SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) AS usedBytes,COUNT(*) AS snapshotCount FROM cloud_snapshots WHERE access_id=? AND product_id=?").bind(claims.access, claims.product).first();
  const usedBytes = Number(usage?.usedBytes || 0), maxBytes = Number(rights.maxBytes || 0);
  return json({ ok: true, checkedAt: new Date().toISOString(), d1: { usedBytes, maxBytes, availableBytes: Math.max(0,maxBytes-usedBytes), snapshotCount: Number(usage?.snapshotCount || 0), percentUsed: maxBytes > 0 ? Math.round(10000*usedBytes/maxBytes)/100 : null }, r2: await r2Usage(env, claims) });
}
// R2 binary file route: the same signed licence/device checks as D1 snapshots.
async function cloudFilesRoute(req, env, url) {
  const match = (req.headers.get('Authorization') || '').match(/^Bearer\s+([^\s]+)$/i);
  if (!match) return json({ error: 'Jeton Cloud manquant.' }, 401);
  let claims;
  try { claims = await verifySignedToken(env, match[1]); }
  catch { return json({ error: 'Jeton Cloud invalide ou expiré.' }, 401); }
  if (claims.kind !== 'cloud' || !validId(claims.product) || typeof claims.access !== 'string' || typeof claims.install !== 'string')
    return json({ error: 'Jeton Cloud invalide.' }, 403);
  const product = await env.DB.prepare('SELECT status FROM products WHERE product_id=? AND product_id NOT IN (SELECT product_id FROM deleted_products)')
    .bind(claims.product).first();
  if (!product || product.status !== 'active') return json({ error: 'Application désactivée.' }, 403);
  if (claims.scope === 'trial') {
    const trial = await env.DB.prepare('SELECT expires_at FROM trials WHERE product_id=? AND installation_hash=?')
      .bind(claims.product, claims.install).first();
    if (!trial || claims.access !== 'trial:' + claims.install || Date.parse(trial.expires_at) <= Date.now())
      return json({ error: 'Essai expiré.' }, 403);
  } else if (claims.scope === 'license') {
    const license = await env.DB.prepare('SELECT status,paid_confirmed,expires_at FROM licenses WHERE id=? AND product_id=?')
      .bind(claims.access,claims.product).first();
    if (!license || license.status !== 'active' || !license.paid_confirmed || (license.expires_at && Date.parse(license.expires_at) <= Date.now()))
      return json({ error: 'Licence inactive.' }, 403);
    const activation = await env.DB.prepare('SELECT id FROM activations WHERE license_id=? AND installation_hash=?')
      .bind(claims.access,claims.install).first();
    if (!activation) return json({ error: 'Appareil non autorisé.' }, 403);
  } else return json({ error: 'Portée Cloud invalide.' }, 403);
  const rights = await cloudRights(env,claims.product,claims.access,claims.scope);
  if (!rights.enabled) return json({ error: 'Accès Cloud désactivé.' }, 403);
  if (!await consumeCloudRequest(env,claims.product,claims.access,rights.requestsDay)) return json({ error: 'Quota journalier Cloud atteint.' }, 429);
  return r2Files(req,env,url,claims);
}
function exactSnapshotKeys(value, keys) {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === [...keys].sort().join("|");
}
function validPasskeepCloudSnapshot(productId, snapshot) {
  if (productId !== "PASSKEEP") return true;
  // Keep the v1 schema during the explicit migration window; it remains legacy-risky.
  if (snapshot?.schema === 1 && snapshot?.appId === "passkeep-v1" &&
      exactSnapshotKeys(snapshot, ["schema", "appId", "vault"]) &&
      exactSnapshotKeys(snapshot.vault, ["salt", "store", "recovery", "wrap", "authScheme"]) &&
      typeof snapshot.vault.store === "string" &&
      (snapshot.vault.salt === null || typeof snapshot.vault.salt === "string") &&
      (snapshot.vault.recovery === null || typeof snapshot.vault.recovery === "string") &&
      (snapshot.vault.wrap === null || typeof snapshot.vault.wrap === "string") &&
      typeof snapshot.vault.authScheme === "string") return true;
  if (snapshot?.schema !== 2 || snapshot?.appId !== "passkeep" ||
      !exactSnapshotKeys(snapshot, ["schema", "appId", "crypto", "vault", "recoveryEnvelope"]) ||
      !exactSnapshotKeys(snapshot.crypto, ["cipher", "version"]) ||
      snapshot.crypto.cipher !== "AES-256-GCM" || snapshot.crypto.version !== 2 ||
      !exactSnapshotKeys(snapshot.vault, ["version", "cipher", "iv", "ciphertext"]) ||
      snapshot.vault.version !== 2 || snapshot.vault.cipher !== "AES-256-GCM" ||
      typeof snapshot.vault.iv !== "string" || typeof snapshot.vault.ciphertext !== "string" ||
      !/^[A-Za-z0-9+/_-]+={0,2}$/.test(snapshot.vault.iv) ||
      !/^[A-Za-z0-9+/_-]+={0,2}$/.test(snapshot.vault.ciphertext) ||
      !exactSnapshotKeys(snapshot.recoveryEnvelope, ["version", "cipher", "purpose", "iv", "ciphertext"]) ||
      snapshot.recoveryEnvelope.version !== 2 || snapshot.recoveryEnvelope.cipher !== "AES-256-GCM" ||
      snapshot.recoveryEnvelope.purpose !== "recovery" ||
      typeof snapshot.recoveryEnvelope.iv !== "string" || typeof snapshot.recoveryEnvelope.ciphertext !== "string" ||
      !/^[A-Za-z0-9+/_-]+={0,2}$/.test(snapshot.recoveryEnvelope.iv) ||
      !/^[A-Za-z0-9+/_-]+={0,2}$/.test(snapshot.recoveryEnvelope.ciphertext)) return false;
  try {
    const iv = from64u(snapshot.vault.iv);
    const ciphertext = from64u(snapshot.vault.ciphertext);
    const recoveryIv = from64u(snapshot.recoveryEnvelope.iv);
    const recoveryCiphertext = from64u(snapshot.recoveryEnvelope.ciphertext);
    return iv.byteLength === 12 && ciphertext.byteLength >= 16 && ciphertext.byteLength <= 440000 &&
      recoveryIv.byteLength === 12 && recoveryCiphertext.byteLength >= 16 && recoveryCiphertext.byteLength <= 256;
  } catch { return false; }
}
async function cloudSnapshot(req, env, url) {
  let claims; try { claims = await verifySignedToken(env, req.headers.get("Authorization")?.replace(/^Bearer\s+/i, "")); } catch { return json({ error: "Jeton Cloud invalide ou expiré." }, 401); }
  if (claims.kind !== "cloud" || !validId(claims.product) || typeof claims.access !== "string" || typeof claims.install !== "string") return json({ error: "Jeton Cloud invalide." }, 403);
  const product = await env.DB.prepare("SELECT status FROM products WHERE product_id=? AND product_id NOT IN (SELECT product_id FROM deleted_products)").bind(claims.product).first();
  if (!product || product.status !== "active") return json({ error: "Cette application est désactivée : la synchronisation est suspendue." }, 403);
  if (claims.scope === "trial") {
    const trial = await env.DB.prepare("SELECT expires_at FROM trials WHERE product_id=? AND installation_hash=?").bind(claims.product, claims.install).first();
    if (!trial || Date.parse(trial.expires_at) <= Date.now() || claims.access !== `trial:${claims.install}`) return json({ error: "Essai expiré : l’accès Cloud est suspendu." }, 403);
  } else if (claims.scope === "license") {
    const license = await env.DB.prepare("SELECT status,paid_confirmed,expires_at FROM licenses WHERE id=? AND product_id=?").bind(claims.access, claims.product).first();
    if (!license || license.status !== "active" || !license.paid_confirmed || (license.expires_at && Date.parse(license.expires_at) <= Date.now())) return json({ error: "Licence inactive : l’accès Cloud est suspendu." }, 403);
    const activation = await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(claims.access, claims.install).first();
    if (!activation) return json({ error: "Cet appareil n’est plus autorisé." }, 403);
  } else return json({ error: "Portée Cloud invalide." }, 403);
  const rights=await cloudRights(env,claims.product,claims.access,claims.scope);
  if(!rights.enabled)return json({error:"Accès Cloud désactivé pour cette licence."},403);
  if(!await consumeCloudRequest(env,claims.product,claims.access,rights.requestsDay))return json({error:"Quota journalier Cloud atteint."},429);
  const resource = String(url.searchParams.get("resource") || "default");
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(resource)) return json({ error: "Identifiant de sauvegarde invalide." }, 400);
  const read = async () => {
    const row = await env.DB.prepare("SELECT revision,payload,updated_at AS updatedAt FROM cloud_snapshots WHERE access_id=? AND product_id=? AND resource=?").bind(claims.access, claims.product, resource).first();
    return row ? { resource, revision: row.revision, snapshot: JSON.parse(row.payload), updatedAt: row.updatedAt } : { resource, revision: 0, snapshot: null };
  };
  if (req.method === "GET") return json(await read());
  if (req.method === "DELETE") {
    const deleted = await env.DB.prepare("DELETE FROM cloud_snapshots WHERE access_id=? AND product_id=? AND resource=?").bind(claims.access, claims.product, resource).run();
    return json({ ok: true, deleted: Number(deleted.meta?.changes || 0), resource });
  }
  if (req.method !== "PUT") return json({ error: "Méthode non prise en charge." }, 405);
  const declaredLength = Number(req.headers.get("Content-Length") || 0);
  if (declaredLength > 450000) return json({ error: "La sauvegarde dépasse 450 Ko." }, 413);
  const reader = req.body?.getReader(); if (!reader) return json({ error: "Corps de requête manquant." }, 400);
  const chunks = []; let size = 0;
  while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > 450000) { await reader.cancel(); return json({ error: "La sauvegarde dépasse 450 Ko." }, 413); } chunks.push(part.value); }
  const all = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.length; }
  const raw = new TextDecoder().decode(all);
  let d; try { d = JSON.parse(raw); } catch { return json({ error: "JSON invalide." }, 400); }
  if (!Number.isInteger(d.expectedRevision) || d.expectedRevision < 0 || !d.snapshot || typeof d.snapshot !== "object" || Array.isArray(d.snapshot)) return json({ error: "Révision et instantané valides requis." }, 400);
  if (!validPasskeepCloudSnapshot(claims.product, d.snapshot)) return json({ error: "Format de sauvegarde Passkeep invalide ou champs non autorisés." }, 400);
  const current = await read();
  if (current.revision !== d.expectedRevision) return json({ conflict: true, ...current }, 409);
  const revision = current.revision + 1, now = new Date().toISOString();
  const payload = JSON.stringify(d.snapshot);
  const write = current.revision === 0
    ? await env.DB.prepare("INSERT OR IGNORE INTO cloud_snapshots(access_id,product_id,resource,revision,payload,updated_at) SELECT ?,?,?,?,?,? WHERE (SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) FROM cloud_snapshots WHERE access_id=? AND product_id=?) + length(CAST(? AS BLOB)) <= ?").bind(claims.access,claims.product,resource,revision,payload,now,claims.access,claims.product,payload,rights.maxBytes).run()
    : await env.DB.prepare("UPDATE cloud_snapshots SET revision=?,payload=?,updated_at=? WHERE access_id=? AND product_id=? AND resource=? AND revision=? AND (SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) FROM cloud_snapshots WHERE access_id=? AND product_id=?) - length(CAST(payload AS BLOB)) + length(CAST(? AS BLOB)) <= ?").bind(revision,payload,now,claims.access,claims.product,resource,d.expectedRevision,claims.access,claims.product,payload,rights.maxBytes).run();
  if(!(write.meta?.changes>0)){
    const latest=await read();if(latest.revision!==d.expectedRevision)return json({conflict:true,...latest},409);
    return json({error:"Quota de stockage Cloud atteint."},413);
  }
  return json({ ok: true, resource, revision, updatedAt: now });
}
async function auth(req, env) {
  const got = req.headers.get("Authorization") || "";
  if (safeEqual(got, `Bearer ${env.ADMIN_API_TOKEN || ""}`) && !!env.ADMIN_API_TOKEN) return true;
  // OWNER MASTER may administer every product through the authenticated admin API.
  // The signed licence proof and installation ID travel in dedicated headers, never in URLs.
  const licenseToken = req.headers.get("X-AppForge-Owner-Token") || "";
  const installationId = req.headers.get("X-AppForge-Installation-ID") || "";
  if (!licenseToken || !installationId) return false;
  const owner = await managerOwner({ licenseToken, installationId }, env);
  return !owner.error;
}
async function managerOwner(data, env) {
  const expectedProduct = String(env.BM_OWNER_PRODUCT_ID || "").trim().toUpperCase();
  const installationId = String(data?.installationId || "").trim();
  const licenseToken = String(data?.licenseToken || "").trim();
  if (!validId(expectedProduct)) return { error: "Administration Business Manager non configurée sur le Worker." , status: 503 };
  if (installationId.length < 16 || installationId.length > 120 || licenseToken.length > 8192) return { error: "Preuve propriétaire invalide.", status: 400 };
  let claims;
  try { claims = await verifySignedToken(env, licenseToken); } catch { return { error: "Preuve propriétaire invalide ou expirée.", status: 401 }; }
  const installationHash = await digest(installationId);
  if (claims.v !== 1 || claims.app !== expectedProduct || claims.install !== installationHash || typeof claims.license !== "string" || claims.kind === "trial") return { error: "Cette preuve n’est pas celle du propriétaire Business Manager.", status: 403 };
  const license = await env.DB.prepare("SELECT l.status,l.paid_confirmed,l.plan,l.expires_at,COALESCE(l.license_type,l.plan) AS license_type,l.license_mode,p.status AS product_status FROM licenses l JOIN products p ON p.product_id=l.product_id WHERE l.id=? AND l.product_id=? AND p.product_id NOT IN (SELECT product_id FROM deleted_products)").bind(claims.license, expectedProduct).first();
  if (!license || license.status !== "active" || license.product_status !== "active" || !license.paid_confirmed || license.license_mode !== "owner_master" || license.plan !== "lifetime" || license.expires_at !== null) return { error: "Une licence propriétaire active est requise.", status: 403 };
  if (claims.exp && Date.parse(claims.exp) <= Date.now()) return { error: "Preuve propriétaire expirée.", status: 401 };
  const activation = await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(claims.license, installationHash).first();
  if (!activation) return { error: "Cet appareil n’est plus autorisé.", status: 403 };
  return { licenseId: claims.license, productId: expectedProduct, installationHash };
}
async function dailyUsage(env, add = false, kind = "activation") {
  const day = new Date().toISOString().slice(0, 10);
  const column = kind === "status" ? "status_requests" : kind === "trial" ? "trial_requests" : "activation_requests";
  if (add) await env.DB.prepare(`INSERT INTO usage_daily(day, activation_requests, status_requests, trial_requests) VALUES(?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET ${column}=${column}+1`).bind(day, kind === "activation" ? 1 : 0, kind === "status" ? 1 : 0, kind === "trial" ? 1 : 0).run();
  const row = await env.DB.prepare("SELECT activation_requests,status_requests,trial_requests FROM usage_daily WHERE day=?").bind(day).first();
  const activationRequests = row?.activation_requests || 0, statusRequests = row?.status_requests || 0, trialRequests = row?.trial_requests || 0;
  return { day, activationRequests, statusRequests, trialRequests, totalRequests: activationRequests + statusRequests + trialRequests, softLimit: Number(env.DAILY_API_LIMIT || 50000) };
}
async function startTrial(req, env) {
  const data = await body(req), productId = String(data.productId || "").trim().toUpperCase(), installationId = String(data.installationId || "").trim();
  if (!validId(productId) || installationId.length < 16 || installationId.length > 120) return json({ error: "Informations d’essai invalides." }, 400);
  const beforeUsage = await dailyUsage(env);
  if (beforeUsage.totalRequests >= beforeUsage.softLimit) return json({ error: "Limite quotidienne du service atteinte. Réessayez demain.", usage: beforeUsage }, 429);
  await dailyUsage(env, true, "trial");
  const product = await env.DB.prepare("SELECT product_id FROM products WHERE product_id=? AND status='active' AND product_id NOT IN (SELECT product_id FROM deleted_products)").bind(productId).first();
  if (!product) return json({ error: "Application inconnue ou inactive." }, 404);
  const installationHash = await digest(installationId), now = new Date();
  let trial = await env.DB.prepare("SELECT started_at,expires_at FROM trials WHERE product_id=? AND installation_hash=?").bind(productId, installationHash).first();
  if (!trial) {
    const hours = Math.max(1, Math.min(168, Number(env.TRIAL_HOURS || 168)));
    const startedAt = now.toISOString(), expiresAt = new Date(now.getTime() + hours * 3600000).toISOString();
    await env.DB.prepare("INSERT OR IGNORE INTO trials(product_id,installation_hash,started_at,expires_at) VALUES(?,?,?,?)").bind(productId, installationHash, startedAt, expiresAt).run();
    trial = await env.DB.prepare("SELECT started_at,expires_at FROM trials WHERE product_id=? AND installation_hash=?").bind(productId, installationHash).first();
  }
  if (!trial || Date.parse(trial.expires_at) <= now.getTime()) return json({ active: false, expired: true, error: "La période d’essai est terminée." }, 403);
  const token = await signedToken(env, { v: 1, app: productId, kind: "trial", install: installationHash, iat: trial.started_at, exp: trial.expires_at });
  return json({ ok: true, active: true, token, publicKey: await publicKey(env), cloudAccess: await issueCloudToken(env, productId, `trial:${installationHash}`, installationHash, "trial"), startedAt: trial.started_at, expiresAt: trial.expires_at, offline: true });
}
async function activate(req, env) {
  const data = await body(req);
  const productId = String(data.productId || "").trim().toUpperCase();
  const code = String(data.code || "").trim().toUpperCase();
  const installationId = String(data.installationId || "").trim();
  if (!validId(productId) || code.length < 12 || code.length > 80 || installationId.length < 16 || installationId.length > 120) return json({ error: "Informations d’activation invalides." }, 400);
  const product = await env.DB.prepare("SELECT status FROM products WHERE product_id=? AND product_id NOT IN (SELECT product_id FROM deleted_products)").bind(productId).first();
  if (!product || product.status !== "active") return json({ error: "Cette application est désactivée : les activations sont suspendues." }, 403);
  const beforeUsage = await dailyUsage(env);
  if (beforeUsage.totalRequests >= beforeUsage.softLimit) return json({ error: "Limite quotidienne d’activations atteinte. Réessayez demain.", usage: beforeUsage }, 429);
  const usage = await dailyUsage(env, true, "activation");
  const codeHash = await digest(`${env.CODE_HASH_PEPPER || ""}:${code}`);
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const license = await env.DB.prepare("SELECT id,product_id,status,paid_confirmed,max_devices,expires_at,license_mode FROM licenses WHERE product_id=? AND code_hash=?").bind(productId, codeHash).first();
  if (!license || license.status !== "active" || !license.paid_confirmed) {
    const subject = await digest(`${env.CODE_HASH_PEPPER || ""}:${ip}:${productId}:${codeHash}`);
    const bucket = Math.floor(Date.now() / 900000);
    const attempt = await env.DB.prepare("INSERT INTO activation_attempts(subject_hash,bucket,failures) VALUES(?,?,1) ON CONFLICT(subject_hash,bucket) DO UPDATE SET failures=failures+1 RETURNING failures").bind(subject, bucket).first();
    if ((attempt?.failures || 1) > 5) return json({ error: "Trop d’essais pour ce code. Attendez 15 minutes avant de recommencer." }, 429);
    return json({ error: "Code invalide, paiement non confirmé ou licence désactivée." }, 403);
  }
  if (license.expires_at && Date.parse(license.expires_at) <= Date.now()) return json({ error: "Cette licence a expiré." }, 403);
  const installationHash = await digest(installationId);
  let productDeviceCap = 10;
  try {
    const policy = await env.DB.prepare("SELECT max_devices FROM product_cloud_policies WHERE product_id=?").bind(productId).first();
    if (policy && Number.isInteger(Number(policy.max_devices))) productDeviceCap = Math.max(1, Math.min(10, Number(policy.max_devices)));
  } catch {}
  const effectiveDeviceLimit = Math.min(Number(license.max_devices) || 1, productDeviceCap);
  const prior = await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(license.id, installationHash).first();
  if (!prior) {
    await env.DB.prepare("INSERT OR IGNORE INTO activations(license_id,installation_hash,activated_at,last_seen) SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM activations WHERE license_id=?) < ?").bind(license.id,installationHash,new Date().toISOString(),new Date().toISOString(),license.id,effectiveDeviceLimit).run();
    const registered=await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(license.id,installationHash).first();
    if(!registered)return json({error:"Nombre maximal d’appareils atteint."},403);
  } else {
    await env.DB.prepare("UPDATE activations SET last_seen=? WHERE license_id=? AND installation_hash=?").bind(new Date().toISOString(), license.id, installationHash).run();
  }
  const token = await signedToken(env, { v: 1, app: productId, license: license.id, install: installationHash, iat: new Date().toISOString(), exp: license.expires_at || null });
  return json({ ok: true, token, publicKey: await publicKey(env), licenseMode: license.license_mode || "individual", ownerMaster: license.license_mode === "owner_master", cloudAccess: await issueCloudToken(env, productId, license.id, installationHash), offline: true });
}
async function checkStatus(req, env) {
  const data = await body(req);
  const productId = String(data.productId || "").trim().toUpperCase();
  const token = String(data.token || "").trim();
  const installationId = String(data.installationId || "").trim();
  if (!validId(productId) || token.length > 4096 || installationId.length < 16 || installationId.length > 120) return json({ active: false, error: "Informations de vérification invalides." }, 400);
  const beforeUsage = await dailyUsage(env);
  if (beforeUsage.totalRequests >= beforeUsage.softLimit) return json({ error: "Limite quotidienne du service atteinte.", usage: beforeUsage }, 429);
  await dailyUsage(env, true, "status");
  const parts = token.split(".");
  if (parts.length !== 2) return json({ active: false, invalid: true, error: "Preuve de licence invalide." }, 403);
  let claims;
  try {
    const payloadText = new TextDecoder().decode(from64u(parts[0]));
    claims = JSON.parse(payloadText);
    const key = await crypto.subtle.importKey("jwk", await publicKey(env), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const verified = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, from64u(parts[1]), enc.encode(parts[0]));
    if (!verified) throw new Error("signature");
  } catch {
    return json({ active: false, invalid: true, error: "Preuve de licence invalide." }, 403);
  }
  const installationHash = await digest(installationId);
  if (claims.v !== 1 || claims.app !== productId || claims.install !== installationHash) return json({ active: false, invalid: true, error: "Cette preuve ne correspond pas à cette installation." }, 403);
  const product = await env.DB.prepare("SELECT status FROM products WHERE product_id=? AND product_id NOT IN (SELECT product_id FROM deleted_products)").bind(productId).first();
  if (!product || product.status !== "active") return json({ active: false, revoked: true, error: "Cette application est désactivée : la licence est suspendue." }, 403);
  if (claims.kind === "trial") {
    const trial = await env.DB.prepare("SELECT expires_at FROM trials WHERE product_id=? AND installation_hash=?").bind(productId, installationHash).first();
    if (!trial || Date.parse(trial.expires_at) <= Date.now() || (claims.exp && Date.parse(claims.exp) <= Date.now())) return json({ active: false, expired: true, error: "La période d’essai est terminée." }, 403);
    return json({ active: true, kind: "trial", licenseType: "trial", expiresAt: trial.expires_at, checkedAt: new Date().toISOString() });
  }
  if (typeof claims.license !== "string") return json({ active: false, invalid: true, error: "Cette preuve de licence ne correspond pas." }, 403);
  const license = await env.DB.prepare("SELECT status,paid_confirmed,expires_at,COALESCE(license_type,plan) AS license_type,license_mode,created_at,cloud_enabled FROM licenses WHERE id=? AND product_id=?").bind(claims.license, productId).first();
  if (!license || license.status !== "active" || !license.paid_confirmed) return json({ active: false, revoked: true, error: "Cette licence a été révoquée ou désactivée." }, 403);
  if ((license.expires_at && Date.parse(license.expires_at) <= Date.now()) || (claims.exp && Date.parse(claims.exp) <= Date.now())) return json({ active: false, expired: true, error: "Cette licence a expiré." }, 403);
  const activation = await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(claims.license, installationHash).first();
  if (!activation) return json({ active: false, invalid: true, error: "Cette installation n’est plus autorisée." }, 403);
  return json({ active: true, kind: "license", licenseType: license.license_type || null, licenseMode: license.license_mode || "individual", ownerMaster: license.license_mode === "owner_master", licenseCreatedAt: license.created_at || null, expiresAt: license.expires_at || null, cloudEnabled: license.cloud_enabled === 1, checkedAt: new Date().toISOString() });
}
async function publicKey(env) {
  const jwk = JSON.parse(env.LICENSE_SIGNING_PRIVATE_JWK);
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: true, key_ops: ["verify"] };
}
// Lecture seule des consommations du Worker. Appelée uniquement après auth(req, env).
async function adminR2Usage(env) {
  if (!hasR2(env)) return { available: false, reason: 'not_configured' };
  try {
    const u = await env.DB.prepare('SELECT COALESCE(SUM(size_bytes),0) AS usedBytes, COUNT(*) AS fileCount FROM cloud_files').first();
    return { available: true, usedBytes: Number(u?.usedBytes || 0), fileCount: Number(u?.fileCount || 0) };
  } catch {
    return { available: false, reason: 'table_unavailable' };
  }
}
async function adminQuotas(env) {
  const day = new Date().toISOString().slice(0, 10);
  const api = await dailyUsage(env);
  const cloud = await env.DB.prepare("SELECT COALESCE(SUM(requests),0) AS n FROM cloud_usage_daily WHERE day=?").bind(day).first();
  const storage = await env.DB.prepare("SELECT COUNT(*) AS snapshots, COALESCE(SUM(length(CAST(payload AS BLOB))),0) AS bytes FROM cloud_snapshots").first();
  const licenses = await env.DB.prepare(
    "SELECT l.id, l.customer_name AS customerName, l.product_id AS productId, l.cloud_requests_day AS requestsDay, l.cloud_quota_bytes AS maxBytes, " +
    "COALESCE(u.requests,0) AS requestsToday, " +
    "COALESCE((SELECT SUM(length(CAST(s.payload AS BLOB))) FROM cloud_snapshots s WHERE s.access_id=l.id AND s.product_id=l.product_id),0) AS usedBytes " +
    "FROM licenses l LEFT JOIN cloud_usage_daily u ON u.access_id=l.id AND u.product_id=l.product_id AND u.day=? " +
    "WHERE l.status='active' AND l.cloud_enabled=1 ORDER BY l.created_at DESC LIMIT 200"
  ).bind(day).all();
  return {
    ok: true, day, checkedAt: new Date().toISOString(), api,
    cloud: { requestsToday: Number(cloud?.n || 0) },
    storage: { snapshots: Number(storage?.snapshots || 0), usedBytes: Number(storage?.bytes || 0) },
    r2: await adminR2Usage(env),
    licenses: licenses.results || []
  };
}
async function handle(req, env) {
  const url = new URL(req.url), path = url.pathname.replace(/\/$/, "") || "/";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (path === "/health" && req.method === "GET") return json({ ok: true, service: "AppForge License API", time: new Date().toISOString() });
  if (path === "/v1/config" && req.method === "GET") return json({ publicKey: await publicKey(env), protocol: "appforge-license-v1" });
  if (path === "/v1/activate" && req.method === "POST") return activate(req, env);
  if (path === "/v1/trial" && req.method === "POST") return startTrial(req, env);
  if (path === "/v1/status" && req.method === "POST") return checkStatus(req, env);
  if (path === "/v1/cloud/token" && req.method === "POST") return cloudToken(req, env);
  if (path === "/v1/cloud/quota" && req.method === "GET") return cloudQuota(req, env);
  if ((path === '/v1/cloud/file' && ['GET','PUT'].includes(req.method)) || (path === '/v1/cloud/files' && req.method === 'GET')) return cloudFilesRoute(req,env,url);
  if (path === "/v1/cloud/snapshot" && ["GET", "PUT", "DELETE"].includes(req.method)) return cloudSnapshot(req, env, url);
  if (path === "/v1/admin/products/list" && req.method === "POST") {
    let data; try { data = await body(req); } catch { return json({ error: "JSON invalide." }, 400); }
    const owner = await managerOwner(data, env);
    if (owner.error) return json({ error: owner.error }, owner.status);
    const { results = [] } = await env.DB.prepare("SELECT product_id AS productId,name,status,created_at AS createdAt FROM products WHERE status='active' AND product_id NOT IN (SELECT product_id FROM deleted_products) ORDER BY name COLLATE NOCASE").all();
    return json({ items: results, checkedAt: new Date().toISOString() });
  }
  if (path === "/v1/admin/products" && req.method === "POST") {
    let data; try { data = await body(req); } catch { return json({ error: "JSON invalide." }, 400); }
    const owner = await managerOwner(data, env);
    if (owner.error) return json({ error: owner.error }, owner.status);
    const productId = String(data.productId || "").trim().toUpperCase(), name = String(data.name || "").trim();
    if (!validId(productId) || name.length < 2 || name.length > 80) return json({ error: "Identifiant (3–40 caractères A–Z, 0–9, _ ou -) et nom requis." }, 400);
    try {
      await env.DB.prepare("INSERT INTO products(product_id,name,status,created_at) VALUES(?,?, 'active',?)").bind(productId, name, new Date().toISOString()).run();
    } catch {
      return json({ error: "Cet identifiant d’application existe déjà." }, 409);
    }
    try {
      // Provision an explicit default policy for every newly registered product.
      await env.DB.prepare("INSERT INTO product_cloud_policies(product_id,cloud_enabled,collaboration_enabled,max_users,max_devices,workspace_enabled,updated_at,updated_by) VALUES(?,1,0,1,10,0,?,'admin')").bind(productId, new Date().toISOString()).run();
    } catch {
      return json({ error: "Produit créé, mais politique Cloud indisponible. Vérifiez les migrations D1 avant toute activation." }, 500);
    }
    return json({ ok: true, productId, name }, 201);
  }
  if (!path.startsWith("/admin/")) return json({ error: "Route inconnue." }, 404);
  if (!(await auth(req, env))) return json({ error: "Accès administrateur refusé." }, 401);
  const featureRoute = path.match(/^\/admin\/apps\/([A-Z0-9_-]{3,40})\/features$/);
  if (featureRoute && ["GET", "PUT"].includes(req.method)) {
    const productId = featureRoute[1];
    const product = await env.DB.prepare("SELECT product_id FROM products WHERE product_id=? AND product_id NOT IN (SELECT product_id FROM deleted_products)").bind(productId).first();
    if (!product) return json({ error: "Application introuvable ou archivée." }, 404);
    await env.DB.prepare("INSERT OR IGNORE INTO product_cloud_policies(product_id,cloud_enabled,collaboration_enabled,max_users,max_devices,workspace_enabled,updated_at,updated_by) VALUES(?,1,0,1,10,0,?, 'admin')").bind(productId,new Date().toISOString()).run();
    if (req.method === "GET") {
      const p = await env.DB.prepare("SELECT product_id AS productId,cloud_enabled AS cloudEnabled,collaboration_enabled AS collaborationEnabled,max_users AS maxUsers,max_devices AS maxDevices,workspace_enabled AS workspaceEnabled,updated_at AS updatedAt FROM product_cloud_policies WHERE product_id=?").bind(productId).first();
      return json(p || {});
    }
    let d; try { d = await body(req); } catch { return json({ error: "JSON invalide." }, 400); }
    const bool = v => v === true || v === 1;
    const cloudEnabled = bool(d.cloudEnabled) ? 1 : 0;
    const collaborationEnabled = bool(d.collaborationEnabled) ? 1 : 0;
    const workspaceEnabled = bool(d.workspaceEnabled) ? 1 : 0;
    const maxUsers = Number(d.maxUsers), maxDevices = Number(d.maxDevices);
    if (!Number.isInteger(maxUsers) || maxUsers < 1 || maxUsers > 100) return json({ error: "Nombre d’utilisateurs invalide (1 à 100)." }, 400);
    if (!Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 10) return json({ error: "Nombre d’appareils invalide (1 à 10)." }, 400);
    if (collaborationEnabled && (!cloudEnabled || !workspaceEnabled || maxUsers < 2)) return json({ error: "Le mode collaboratif exige le Cloud, un espace partagé et au moins 2 utilisateurs." }, 400);
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE product_cloud_policies SET cloud_enabled=?,collaboration_enabled=?,max_users=?,max_devices=?,workspace_enabled=?,updated_at=?,updated_by='admin' WHERE product_id=?").bind(cloudEnabled,collaborationEnabled,maxUsers,maxDevices,workspaceEnabled,now,productId).run();
    const saved = await env.DB.prepare("SELECT product_id AS productId,cloud_enabled AS cloudEnabled,collaboration_enabled AS collaborationEnabled,max_users AS maxUsers,max_devices AS maxDevices,workspace_enabled AS workspaceEnabled,updated_at AS updatedAt FROM product_cloud_policies WHERE product_id=?").bind(productId).first();
    return json({ ok: true, ...saved });
  }
  if (path === "/admin/usage" && req.method === "GET") return json(await dailyUsage(env));
  if (path === "/admin/quotas" && req.method === "GET") return json(await adminQuotas(env));
  if (path === "/admin/trials" && req.method === "GET") {
    const now = new Date().toISOString();
    const { results = [] } = await env.DB.prepare("SELECT t.product_id AS productId,p.name AS appName,COUNT(*) AS total,SUM(CASE WHEN t.expires_at>? THEN 1 ELSE 0 END) AS active,SUM(CASE WHEN t.expires_at<=? THEN 1 ELSE 0 END) AS expired,MIN(CASE WHEN t.expires_at>? THEN t.expires_at ELSE NULL END) AS nextExpiry FROM trials t JOIN products p ON p.product_id=t.product_id GROUP BY t.product_id,p.name ORDER BY p.name").bind(now, now, now).all();
    const totals = results.reduce((a, r) => ({ total: a.total + Number(r.total || 0), active: a.active + Number(r.active || 0), expired: a.expired + Number(r.expired || 0) }), { total: 0, active: 0, expired: 0 });
    return json({ ...totals, items: results, checkedAt: now });
  }
  if (path === "/admin/apps" && req.method === "GET") {
    const { results = [] } = await env.DB.prepare("SELECT product_id AS productId,name,status,created_at AS createdAt FROM products WHERE product_id NOT IN (SELECT product_id FROM deleted_products) ORDER BY created_at DESC").all();
    return json({ items: results });
  }
  if (path === "/admin/apps" && req.method === "POST") {
    const d = await body(req), productId = String(d.productId || "").trim().toUpperCase(), name = String(d.name || "").trim();
    if (!validId(productId) || name.length < 2 || name.length > 80) return json({ error: "Identifiant (3–40 caractères A–Z, 0–9, _ ou -) et nom requis." }, 400);
    try {
      await env.DB.prepare("INSERT INTO products(product_id,name,status,created_at) VALUES(?,?, 'active',?)").bind(productId, name, new Date().toISOString()).run();
    } catch {
      return json({ error: "Cet identifiant d’application existe déjà." }, 409);
    }
    try {
      // Provision an explicit default policy for every newly registered product.
      await env.DB.prepare("INSERT INTO product_cloud_policies(product_id,cloud_enabled,collaboration_enabled,max_users,max_devices,workspace_enabled,updated_at,updated_by) VALUES(?,1,0,1,10,0,?,'admin')").bind(productId, new Date().toISOString()).run();
    } catch {
      return json({ error: "Produit créé, mais politique Cloud indisponible. Vérifiez les migrations D1 avant toute activation." }, 500);
    }
    return json({ ok: true, productId, name }, 201);
  }
  const appRoute = path.match(/^\/admin\/apps\/([A-Z0-9_-]{3,40})$/);
  if (appRoute && req.method === "PATCH") {
    const d = await body(req), name = String(d.name || "").trim(), status = d.status === "inactive" ? "inactive" : d.status === "active" ? "active" : "";
    if (name.length < 2 || name.length > 80 || !status) return json({ error: "Nom et état valides requis." }, 400);
    const r = await env.DB.prepare("UPDATE products SET name=?,status=? WHERE product_id=?").bind(name,status,appRoute[1]).run();
    await env.DB.prepare("DELETE FROM deleted_products WHERE product_id=?").bind(appRoute[1]).run();
    return json({ ok: true, changed: r.meta?.changes || 0 });
  }
  if (appRoute && req.method === "DELETE") {
    const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM licenses WHERE product_id=? AND status='active'").bind(appRoute[1]).first();
    if ((active?.n || 0) > 0) return json({ error: "Révoque ou supprime d’abord les licences actives de cette application." }, 409);
    const related = await env.DB.prepare("SELECT COUNT(*) AS n FROM licenses WHERE product_id=?").bind(appRoute[1]).first();
    if ((related?.n || 0) > 0) {
      await env.DB.batch([env.DB.prepare("UPDATE products SET status='inactive' WHERE product_id=?").bind(appRoute[1]),env.DB.prepare("INSERT OR IGNORE INTO deleted_products(product_id,deleted_at) VALUES(?,?)").bind(appRoute[1],new Date().toISOString())]);
      return json({ ok: true, archived: true, changed: 1 });
    }
    const r = await env.DB.prepare("DELETE FROM products WHERE product_id=?").bind(appRoute[1]).run();
    return json({ ok: true, archived: false, changed: r.meta?.changes || 0 });
  }
  if (path === "/admin/licenses" && req.method === "GET") {
    const productId = url.searchParams.get("productId") || "";
    const { results = [] } = await env.DB.prepare("SELECT l.id,l.product_id AS productId,l.customer_name AS customerName,l.customer_email AS customerEmail,l.status,COALESCE(l.license_type,l.plan) AS plan,l.license_mode AS licenseMode,l.max_devices AS maxDevices,l.expires_at AS expiresAt,l.payment_reference AS paymentReference,l.created_at AS createdAt,(SELECT COUNT(*) FROM activations a WHERE a.license_id=l.id) AS activations FROM licenses l WHERE l.id NOT IN (SELECT license_id FROM deleted_licenses) AND (?='' OR l.product_id=?) ORDER BY l.created_at DESC LIMIT 500").bind(productId, productId).all();
    return json({ items: results });
  }
  if (path === "/admin/licenses" && req.method === "POST") {
    const d = await body(req), productId = String(d.productId || "").trim().toUpperCase(), customerName = String(d.customerName || "").trim(), owner = d.plan === "owner", internalTest = d.plan === "test_day", plan = ["test_day","monthly","annual","lifetime","owner"].includes(d.plan) ? d.plan : "", requestedMode = d.licenseMode == null ? "individual" : String(d.licenseMode), licenseMode = owner ? "owner_master" : requestedMode, paymentReference = String(d.paymentReference || "").trim(), maxDevices = Math.min(10, Math.max(1, Number(d.maxDevices) || 1));
    if (!validId(productId) || customerName.length < 2 || !plan || (owner ? paymentReference !== "OWNER-TEST" : internalTest ? paymentReference !== "INTERNAL-TEST" : (!paymentReference || d.paymentConfirmed !== true))) return json({ error: "Application, client, type de licence et référence valide sont obligatoires. Le paiement doit être confirmé pour une licence client." }, 400);
    if (!owner && !["individual", "collaborative"].includes(licenseMode)) return json({ error: "Mode de licence invalide : choisissez individual ou collaborative." }, 400);
    const product = await env.DB.prepare("SELECT product_id FROM products WHERE product_id=? AND status='active' AND product_id NOT IN (SELECT product_id FROM deleted_products)").bind(productId).first();
    if (!product) return json({ error: "Application inconnue ou inactive." }, 404);
    if (owner && productId !== String(env.BM_OWNER_PRODUCT_ID || "").trim().toUpperCase()) return json({ error: "La licence OWNER MASTER doit être rattachée au produit Business Manager principal." }, 400);
    if (licenseMode === "collaborative") {
      const policy = await env.DB.prepare("SELECT collaboration_enabled,workspace_enabled,max_users FROM product_cloud_policies WHERE product_id=?").bind(productId).first();
      if (!policy || policy.collaboration_enabled !== 1 || policy.workspace_enabled !== 1 || Number(policy.max_users) < 2) return json({ error: "La collaboration doit être activée dans la politique du produit avant de créer une licence collaborative." }, 409);
    }
    const code = codeValue(), codeHash = await digest(`${env.CODE_HASH_PEPPER || ""}:${code}`), id = crypto.randomUUID(), now = new Date().toISOString();
    const durationDays = { test_day: 1, monthly: 30, annual: 365 }[plan];
    const expiresAt = durationDays ? new Date(Date.now() + durationDays * 86400000).toISOString() : null;
    const dbPlan = ["lifetime","owner"].includes(plan) ? "lifetime" : "annual";
    await env.DB.prepare("INSERT INTO licenses(id,product_id,customer_name,customer_email,code_hash,status,paid_confirmed,plan,max_devices,expires_at,payment_reference,created_at,license_type,license_mode) VALUES(?,?,?,?,?,'active',1,?,?,?,?,?,?,?)").bind(id, productId, customerName, String(d.customerEmail || "").slice(0,160), codeHash, dbPlan, maxDevices, expiresAt, paymentReference.slice(0,100), now, plan, licenseMode).run();
    return json({ ok: true, id, productId, customerName, code, plan, licenseMode, ownerMaster: licenseMode === "owner_master", maxDevices, expiresAt, createdAt: now, cloudEnabled: true, cloudAvailableAfterActivation: true }, 201);
  }
  const cloudAdmin=path.match(/^\/admin\/licenses\/([0-9a-f-]{36})\/cloud$/i);
  if(cloudAdmin&&req.method==='GET'){
    const row=await env.DB.prepare("SELECT cloud_enabled AS enabled,cloud_quota_bytes AS maxBytes,cloud_requests_day AS requestsDay FROM licenses WHERE id=?").bind(cloudAdmin[1]).first();
    return row?json({...row,enabled:row.enabled===1}):json({error:"Licence inconnue."},404);
  }
  if(cloudAdmin&&req.method==='PATCH'){
    const d=await body(req),maxBytes=Number(d.maxBytes),requestsDay=Number(d.requestsDay);
    if(typeof d.enabled!=='boolean'||!Number.isSafeInteger(maxBytes)||maxBytes<1024||maxBytes>1073741824||!Number.isSafeInteger(requestsDay)||requestsDay<1||requestsDay>100000)return json({error:"Droits et quotas Cloud invalides."},400);
    const r=await env.DB.prepare("UPDATE licenses SET cloud_enabled=?,cloud_quota_bytes=?,cloud_requests_day=? WHERE id=?").bind(d.enabled?1:0,maxBytes,requestsDay,cloudAdmin[1]).run();
    return r.meta?.changes?json({ok:true,cloudEnabled:d.enabled,maxBytes,requestsDay}):json({error:"Licence inconnue."},404);
  }
  const licenseRoute = path.match(/^\/admin\/licenses\/([0-9a-f-]{36})$/i);
  if (licenseRoute && req.method === "PATCH") {
    const d = await body(req), customerName = String(d.customerName || "").trim(), customerEmail = String(d.customerEmail || "").trim(), paymentReference = String(d.paymentReference || "").trim(), maxDevices = Number(d.maxDevices);
    if (customerName.length < 2 || customerName.length > 120 || customerEmail.length > 160 || paymentReference.length > 100 || !Number.isInteger(maxDevices) || maxDevices < 1 || maxDevices > 10) return json({ error: "Nom, e-mail, référence ou nombre d’appareils invalide." }, 400);
    const r = await env.DB.prepare("UPDATE licenses SET customer_name=?,customer_email=?,payment_reference=?,max_devices=? WHERE id=? AND status IN ('active','revoked')").bind(customerName,customerEmail,paymentReference,maxDevices,licenseRoute[1]).run();
    return json({ ok: true, changed: r.meta?.changes || 0 });
  }
  if (licenseRoute && req.method === "DELETE") {
    const existing = await env.DB.prepare("SELECT id FROM licenses WHERE id=?").bind(licenseRoute[1]).first();
    if (!existing) return json({ error: "Licence introuvable." }, 404);
    const now = new Date().toISOString();
    await env.DB.batch([env.DB.prepare("UPDATE licenses SET status='revoked',revoked_at=COALESCE(revoked_at,?) WHERE id=? AND status='active'").bind(now,licenseRoute[1]),env.DB.prepare("INSERT OR IGNORE INTO deleted_licenses(license_id,deleted_at) VALUES(?,?)").bind(licenseRoute[1],now)]);
    return json({ ok: true, changed: 1, revoked: true });
  }
  const revoke = path.match(/^\/admin\/licenses\/([0-9a-f-]{36})\/revoke$/i);
  if (revoke && req.method === "POST") {
    const changed = await env.DB.prepare("UPDATE licenses SET status='revoked',revoked_at=? WHERE id=? AND status='active'").bind(new Date().toISOString(), revoke[1]).run();
    return json({ ok: true, changed: changed.meta?.changes || 0 });
  }
  return json({ error: "Route inconnue." }, 404);
}
export default { async fetch(req, env) { try { return await handle(req, env); } catch (err) { if (err?.status === 400) return json({ error: err.message || "Requête invalide." }, 400); return json({ error: "Erreur serveur. Vérifiez la configuration du service." }, 500); } } };
