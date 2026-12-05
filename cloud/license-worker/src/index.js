import { r2Files, r2Usage, hasR2 } from './r2-files.js';
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-AppForge-Expected-Revision",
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
async function body(req) { try { return await req.json(); } catch { throw new Error("JSON invalide."); } }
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
  if(scope==='trial'){const trial=await env.DB.prepare("SELECT expires_at FROM trials WHERE product_id=? AND installation_hash=?").bind(productId,accessId.slice(6)).first();return {enabled:!!trial&&Date.parse(trial.expires_at)>Date.now(),maxBytes:5242880,requestsDay:1000,expiresAt:trial?.expires_at||null};}
  const row=await env.DB.prepare("SELECT cloud_enabled,cloud_quota_bytes,cloud_requests_day,expires_at,status,paid_confirmed FROM licenses WHERE id=? AND product_id=?").bind(accessId,productId).first();
  return {enabled:!!row&&row.cloud_enabled===1&&row.status==='active'&&!!row.paid_confirmed&&(!row.expires_at||Date.parse(row.expires_at)>Date.now()),maxBytes:row?.cloud_quota_bytes||0,requestsDay:row?.cloud_requests_day||0,expiresAt:row?.expires_at||null};
}
async function consumeCloudRequest(env, productId, accessId, limit) {
  const day=new Date().toISOString().slice(0,10);
  const row=await env.DB.prepare("INSERT INTO cloud_usage_daily(access_id,product_id,day,requests) VALUES(?,?,?,1) ON CONFLICT(access_id,product_id,day) DO UPDATE SET requests=requests+1 WHERE requests<? RETURNING requests").bind(accessId,productId,day,limit).first();
  return !!row;
}
async function issueCloudToken(env, productId, accessId, installationHash, scope = "license", extraClaims = {}) {
  const rights=await cloudRights(env,productId,accessId,scope);
  if(!rights.enabled)return {enabled:false};
  const expiresAt = new Date(Math.min(Date.now()+6*3600000,rights.expiresAt?Date.parse(rights.expiresAt):Infinity)).toISOString();
  return { enabled:true, token: await signedToken(env, { v: 1, kind: "cloud", scope, product: productId, access: accessId, install: installationHash, ...extraClaims, iat: new Date().toISOString(), exp: expiresAt }), expiresAt, maxBytes:rights.maxBytes, requestsDay:rights.requestsDay };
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
    return json({ ok: true, ...(await issueCloudToken(env, productId, `trial:${install}`, install, "trial")), offline: false });
  }
  if (typeof claims.license !== "string") return json({ error: "Cette preuve ne contient pas de licence active." }, 403);
  const license = await env.DB.prepare("SELECT status,paid_confirmed,expires_at,COALESCE(license_type,plan) AS license_type,created_at,cloud_enabled FROM licenses WHERE id=? AND product_id=?").bind(claims.license, productId).first();
  if (!license || license.status !== "active" || !license.paid_confirmed || (license.expires_at && Date.parse(license.expires_at) <= Date.now())) return json({ error: "Licence inactive ou expirée : l’accès Cloud est suspendu." }, 403);
  const activation = await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(claims.license, install).first();
  if (!activation) return json({ error: "Cet appareil n’est plus autorisé." }, 403);
  await env.DB.prepare("UPDATE activations SET last_seen=? WHERE license_id=? AND installation_hash=?").bind(new Date().toISOString(), claims.license, install).run();
  const tenant = await env.DB.prepare("SELECT tenant_id AS tenantId,multi_user_enabled AS multiUserEnabled,multi_store_enabled AS multiStoreEnabled FROM identity_tenants WHERE product_id=? AND license_id=? AND status='active'").bind(productId,claims.license).first();
  let identityClaims = {};
  if (tenant?.multiUserEnabled === 1 || tenant?.multiStoreEnabled === 1) {
    const identityToken = String(data.identitySessionToken || "").trim();
    if (identityToken.length < 32 || identityToken.length > 256) return json({ error: "Connectez-vous avec votre compte utilisateur avant la synchronisation Cloud." }, 401);
    const ctx = await identitySession(new Request(req.url,{headers:{Authorization:`Bearer ${identityToken}`}}),env);
    if (!ctx || ctx.tenantId !== tenant.tenantId || ctx.licenseId !== claims.license || ctx.productId !== productId) return json({ error: "Session utilisateur invalide, expirée ou liée à un autre espace." }, 403);
    identityClaims = { identityTenant:ctx.tenantId, identityUser:ctx.userId, identityMembership:ctx.membershipId, identityRole:ctx.role, identitySessionHash:await digest(identityToken) };
  }
  const rights=await cloudRights(env,productId,claims.license,"license");
  if(!rights.enabled)return json({error:"Accès Cloud désactivé pour cette licence."},403);
  if(!await consumeCloudRequest(env,productId,claims.license,rights.requestsDay))return json({error:"Quota journalier Cloud atteint."},429);
  return json({ ok: true, ...(await issueCloudToken(env, productId, claims.license, install, "license", identityClaims)), offline: false });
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
  const tenant = claims.scope==='license' ? await env.DB.prepare("SELECT multi_user_enabled,multi_store_enabled FROM identity_tenants WHERE product_id=? AND license_id=? AND status='active'").bind(claims.product,claims.access).first() : null;
  if (tenant?.multi_user_enabled===1 || tenant?.multi_store_enabled===1) return json({error:'Les fichiers R2 multi-utilisateurs restent désactivés jusqu’à leur isolation par boutique.'},403);
  const rights = await cloudRights(env,claims.product,claims.access,claims.scope);
  if (!rights.enabled) return json({ error: 'Accès Cloud désactivé.' }, 403);
  if (!await consumeCloudRequest(env,claims.product,claims.access,rights.requestsDay)) return json({ error: 'Quota journalier Cloud atteint.' }, 429);
  return r2Files(req,env,url,claims);
}

function identitySnapshotWriteAllowed(role,before,after){
 if(["owner","administrator","manager"].includes(role))return true;
 const same=(a,b)=>JSON.stringify(a??null)===JSON.stringify(b??null);
 const oldTx=Array.isArray(before?.transactions)?before.transactions:[],newTx=Array.isArray(after?.transactions)?after.transactions:[];
 if(newTx.length<oldTx.length)return false;
 for(let i=0;i<oldTx.length;i++)if(!same(oldTx[i],newTx[i]))return false;
 const added=newTx.slice(oldTx.length);
 const oldProducts=new Map((before?.products||[]).map(x=>[String(x.id),x])),newProducts=new Map((after?.products||[]).map(x=>[String(x.id),x]));
 if(role==="salesperson"||role==="cashier"){
  const oldContacts=Array.isArray(before?.contacts)?before.contacts:[],newContacts=Array.isArray(after?.contacts)?after.contacts:[];
  if(newContacts.length<oldContacts.length||oldContacts.some((x,i)=>!same(x,newContacts[i]))||newContacts.slice(oldContacts.length).some(x=>x?.role!=="client"))return false;
  if(!same(before?.settings,after?.settings)||Number(before?.cashOpening||0)!==Number(after?.cashOpening||0))return false;
  if(added.some(t=>t?.type!=="sale"&&(role!=="cashier"||!["cashin","cashout"].includes(t?.type))))return false;
  for(const [id,p] of oldProducts){const n=newProducts.get(id);if(!n)return false;const oldQty=Number(p.qty)||0,newQty=Number(n.qty)||0;const a={...p},b={...n};delete a.qty;delete b.qty;if(!same(a,b)||newQty>oldQty)return false;}
  if(newProducts.size!==oldProducts.size)return false;
  return true;
 }
 if(role==="stock_manager"){
  if(!same(before?.contacts,after?.contacts)||!same(before?.settings,after?.settings)||Number(before?.cashOpening||0)!==Number(after?.cashOpening||0))return false;
  if(added.some(t=>!["purchase","stock_adjustment"].includes(t?.type)))return false;
  return true;
 }
 return false;
}
async function identityCloudAccess(env,claims,resource,write=false){
 const tenant=await env.DB.prepare("SELECT tenant_id AS tenantId,multi_user_enabled AS multiUserEnabled,multi_store_enabled AS multiStoreEnabled FROM identity_tenants WHERE product_id=? AND license_id=? AND status='active'").bind(claims.product,claims.access).first();
 if(!tenant||(tenant.multiUserEnabled!==1&&tenant.multiStoreEnabled!==1))return claims.identityTenant?{error:"Jeton utilisateur inattendu."}:null;
 if(!claims.identityTenant||!claims.identityUser||!claims.identityMembership||!claims.identitySessionHash||claims.identityTenant!==tenant.tenantId)return{error:"Une session utilisateur est obligatoire."};
 const now=new Date().toISOString();
 const session=await env.DB.prepare("SELECT s.session_id AS sessionId,s.user_id AS userId,m.role,m.status AS membershipStatus,u.status AS userStatus,t.status AS tenantStatus FROM identity_sessions s JOIN identity_users u ON u.tenant_id=s.tenant_id AND u.user_id=s.user_id JOIN identity_memberships m ON m.tenant_id=s.tenant_id AND m.user_id=s.user_id JOIN identity_tenants t ON t.tenant_id=s.tenant_id WHERE s.token_hash=? AND s.tenant_id=? AND s.user_id=? AND s.revoked_at IS NULL AND s.expires_at>?").bind(claims.identitySessionHash,claims.identityTenant,claims.identityUser,now).first();
 if(!session||session.userStatus!=="active"||session.membershipStatus!=="active"||session.tenantStatus!=="active"||session.role!==claims.identityRole)return{error:"Session utilisateur révoquée ou non autorisée."};
 const match=String(resource||"").match(/^store_([0-9a-f-]{36})$/i);if(!match)return{error:"La synchronisation multi-boutique exige une ressource propre à une boutique."};
 const store=await env.DB.prepare("SELECT store_id FROM identity_stores WHERE tenant_id=? AND store_id=? AND status='active'").bind(tenant.tenantId,match[1]).first();if(!store)return{error:"Boutique inconnue ou inactive."};
 if(!["owner","administrator"].includes(session.role)){
  const assigned=await env.DB.prepare("SELECT 1 AS allowed FROM identity_membership_stores WHERE tenant_id=? AND membership_id=? AND store_id=?").bind(tenant.tenantId,claims.identityMembership,match[1]).first();
  if(!assigned)return{error:"Ce compte n’est pas affecté à cette boutique."};
 }
 return{tenantId:tenant.tenantId,userId:session.userId,role:session.role,storeId:match[1],sessionId:session.sessionId,writeAllowed:write};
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
  const identity = await identityCloudAccess(env,claims,resource,req.method==="PUT");
  if (identity?.error) return json({error:identity.error},403);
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
  const current = await read();
  if (current.revision !== d.expectedRevision) return json({ conflict: true, ...current }, 409);
  const revision = current.revision + 1, now = new Date().toISOString();
  if (identity && req.method === "PUT" && !identitySnapshotWriteAllowed(identity.role,current.snapshot,d.snapshot)) return json({error:"Votre rôle ne permet pas de modifier ces données. Seules les opérations autorisées par votre profil sont acceptées."},403);
  const payload = JSON.stringify(d.snapshot);
  const write = current.revision === 0
    ? await env.DB.prepare("INSERT OR IGNORE INTO cloud_snapshots(access_id,product_id,resource,revision,payload,updated_at) SELECT ?,?,?,?,?,? WHERE (SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) FROM cloud_snapshots WHERE access_id=? AND product_id=?) + length(CAST(? AS BLOB)) <= ?").bind(claims.access,claims.product,resource,revision,payload,now,claims.access,claims.product,payload,rights.maxBytes).run()
    : await env.DB.prepare("UPDATE cloud_snapshots SET revision=?,payload=?,updated_at=? WHERE access_id=? AND product_id=? AND resource=? AND revision=? AND (SELECT COALESCE(SUM(length(CAST(payload AS BLOB))),0) FROM cloud_snapshots WHERE access_id=? AND product_id=?) - length(CAST(payload AS BLOB)) + length(CAST(? AS BLOB)) <= ?").bind(revision,payload,now,claims.access,claims.product,resource,d.expectedRevision,claims.access,claims.product,payload,rights.maxBytes).run();
  if(!(write.meta?.changes>0)){
    const latest=await read();if(latest.revision!==d.expectedRevision)return json({conflict:true,...latest},409);
    return json({error:"Quota de stockage Cloud atteint."},413);
  }
  if (!(write.meta?.changes > 0)) return json({ conflict: true, ...(await read()) }, 409);
  if (identity) await identityAudit(env,identity.tenantId,identity.userId,"store.snapshot.write","store",identity.storeId,identity.storeId,{revision,role:identity.role});
  return json({ ok: true, resource, revision, updatedAt: now });
}
async function auth(req, env) {
  const got = req.headers.get("Authorization") || "";
  return safeEqual(got, `Bearer ${env.ADMIN_API_TOKEN || ""}`) && !!env.ADMIN_API_TOKEN;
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
  const license = await env.DB.prepare("SELECT status,paid_confirmed,expires_at,COALESCE(license_type,plan) AS license_type FROM licenses WHERE id=? AND product_id=?").bind(claims.license, expectedProduct).first();
  if (!license || license.status !== "active" || !license.paid_confirmed || license.license_type !== "owner" || (license.expires_at && Date.parse(license.expires_at) <= Date.now())) return { error: "Une licence propriétaire active est requise.", status: 403 };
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
  const product = await env.DB.prepare("SELECT product_id FROM products WHERE product_id=? AND status='active'").bind(productId).first();
  if (!product) return json({ error: "Application inconnue ou inactive." }, 404);
  const installationHash = await digest(installationId), now = new Date();
  let trial = await env.DB.prepare("SELECT started_at,expires_at FROM trials WHERE product_id=? AND installation_hash=?").bind(productId, installationHash).first();
  if (!trial) {
    const hours = Math.max(1, Math.min(168, Number(env.TRIAL_HOURS || 72)));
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
  const license = await env.DB.prepare("SELECT id,product_id,status,paid_confirmed,max_devices,expires_at FROM licenses WHERE product_id=? AND code_hash=?").bind(productId, codeHash).first();
  if (!license || license.status !== "active" || !license.paid_confirmed) {
    const subject = await digest(`${env.CODE_HASH_PEPPER || ""}:${ip}:${productId}:${codeHash}`);
    const bucket = Math.floor(Date.now() / 900000);
    const attempt = await env.DB.prepare("INSERT INTO activation_attempts(subject_hash,bucket,failures) VALUES(?,?,1) ON CONFLICT(subject_hash,bucket) DO UPDATE SET failures=failures+1 RETURNING failures").bind(subject, bucket).first();
    if ((attempt?.failures || 1) > 5) return json({ error: "Trop d’essais pour ce code. Attendez 15 minutes avant de recommencer." }, 429);
    return json({ error: "Code invalide, paiement non confirmé ou licence désactivée." }, 403);
  }
  if (license.expires_at && new Date(license.expires_at).getTime() < Date.now()) return json({ error: "Cette licence a expiré." }, 403);
  const installationHash = await digest(installationId);
  const prior = await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(license.id, installationHash).first();
  if (!prior) {
    await env.DB.prepare("INSERT OR IGNORE INTO activations(license_id,installation_hash,activated_at,last_seen) SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM activations WHERE license_id=?) < (SELECT max_devices FROM licenses WHERE id=?)").bind(license.id,installationHash,new Date().toISOString(),new Date().toISOString(),license.id,license.id).run();
    const registered=await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(license.id,installationHash).first();
    if(!registered)return json({error:"Nombre maximal d’appareils atteint."},403);
  } else {
    await env.DB.prepare("UPDATE activations SET last_seen=? WHERE license_id=? AND installation_hash=?").bind(new Date().toISOString(), license.id, installationHash).run();
  }
  const token = await signedToken(env, { v: 1, app: productId, license: license.id, install: installationHash, iat: new Date().toISOString(), exp: license.expires_at || null });
  return json({ ok: true, token, publicKey: await publicKey(env), cloudAccess: await issueCloudToken(env, productId, license.id, installationHash), offline: true });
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
  const license = await env.DB.prepare("SELECT status,paid_confirmed,expires_at,COALESCE(license_type,plan) AS license_type,created_at,cloud_enabled FROM licenses WHERE id=? AND product_id=?").bind(claims.license, productId).first();
  if (!license || license.status !== "active" || !license.paid_confirmed) return json({ active: false, revoked: true, error: "Cette licence a été révoquée ou désactivée." }, 403);
  if ((license.expires_at && new Date(license.expires_at).getTime() < Date.now()) || (claims.exp && Date.parse(claims.exp) < Date.now())) return json({ active: false, expired: true, error: "Cette licence a expiré." }, 403);
  const activation = await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(claims.license, installationHash).first();
  if (!activation) return json({ active: false, invalid: true, error: "Cette installation n’est plus autorisée." }, 403);
  return json({ active: true, kind: "license", licenseType: license.license_type || null, licenseCreatedAt: license.created_at || null, expiresAt: license.expires_at || null, cloudEnabled: license.cloud_enabled === 1, checkedAt: new Date().toISOString() });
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

const IDENTITY_ROLES=new Set(["owner","administrator","manager","salesperson","cashier","stock_manager"]);
const IDENTITY_ITERATIONS=310000;
async function identityPassword(password,salt){
 const material=await crypto.subtle.importKey("raw",enc.encode(password),"PBKDF2",false,["deriveBits"]);
 return b64u(await crypto.subtle.deriveBits({name:"PBKDF2",salt,iterations:IDENTITY_ITERATIONS,hash:"SHA-256"},material,256));
}
async function identityNewPassword(password){const salt=crypto.getRandomValues(new Uint8Array(16));return{salt:b64u(salt),hash:await identityPassword(password,salt),iterations:IDENTITY_ITERATIONS};}
function identityUsername(v){return String(v||"").trim().normalize("NFKC");}
function identityValidPassword(v){return typeof v==="string"&&v.length>=10&&v.length<=128&&!/^\s|\s$/.test(v);}
async function identityLicenseProof(d,env){
 const productId=String(d?.productId||"").trim().toUpperCase(),installationId=String(d?.installationId||"").trim();
 if(!validId(productId)||installationId.length<16||installationId.length>120||typeof d?.licenseToken!=="string"||d.licenseToken.length>8192)return{error:"Preuve de licence ou appareil invalide.",status:400};
 let c;try{c=await verifySignedToken(env,d.licenseToken)}catch{return{error:"Preuve de licence invalide ou expirée.",status:401}}
 const installationHash=await digest(installationId);
 if(c.v!==1||c.app!==productId||c.install!==installationHash||typeof c.license!=="string"||c.kind==="trial")return{error:"Une licence payante active est requise pour gérer les comptes.",status:403};
 const product=await env.DB.prepare("SELECT status FROM products WHERE product_id=? AND product_id NOT IN (SELECT product_id FROM deleted_products)").bind(productId).first();if(!product||product.status!=="active")return{error:"Cette application est désactivée.",status:403};
 const l=await env.DB.prepare("SELECT status,paid_confirmed,expires_at FROM licenses WHERE id=? AND product_id=?").bind(c.license,productId).first();
 if(!l||l.status!=="active"||!l.paid_confirmed||(l.expires_at&&Date.parse(l.expires_at)<=Date.now()))return{error:"Licence inactive ou expirée.",status:403};
 const a=await env.DB.prepare("SELECT id FROM activations WHERE license_id=? AND installation_hash=?").bind(c.license,installationHash).first();
 if(!a)return{error:"Cet appareil n’est plus autorisé.",status:403};
 return{productId,licenseId:c.license,installationHash};
}
async function identityAudit(env,tenantId,actorUserId,action,targetType=null,targetId=null,storeId=null,metadata={}){
 await env.DB.prepare("INSERT INTO identity_audit_log(event_id,tenant_id,actor_user_id,action,target_type,target_id,store_id,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(),tenantId,actorUserId||null,action,targetType,targetId,storeId,JSON.stringify(metadata).slice(0,2000),new Date().toISOString()).run();
}
async function identitySession(req,env){
 const raw=(req.headers.get("Authorization")||"").replace(/^Bearer\s+/i,"").trim();if(raw.length<32||raw.length>256)return null;
 const now=new Date().toISOString(),hash=await digest(raw);
 const r=await env.DB.prepare("SELECT s.session_id AS sessionId,s.tenant_id AS tenantId,s.user_id AS userId,s.expires_at AS expiresAt,u.username,u.display_name AS displayName,u.status AS userStatus,m.membership_id AS membershipId,m.role,m.status AS membershipStatus,t.product_id AS productId,t.license_id AS licenseId,t.display_name AS tenantDisplayName,t.status AS tenantStatus,t.multi_user_enabled AS multiUserEnabled,t.multi_store_enabled AS multiStoreEnabled,l.status AS licenseStatus,l.paid_confirmed AS paidConfirmed,l.expires_at AS licenseExpiresAt FROM identity_sessions s JOIN identity_users u ON u.tenant_id=s.tenant_id AND u.user_id=s.user_id JOIN identity_memberships m ON m.tenant_id=s.tenant_id AND m.user_id=s.user_id JOIN identity_tenants t ON t.tenant_id=s.tenant_id JOIN licenses l ON l.id=t.license_id AND l.product_id=t.product_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at>? LIMIT 1").bind(hash,now).first();
 if(!r||r.userStatus!=="active"||r.membershipStatus!=="active"||r.tenantStatus!=="active"||r.licenseStatus!=="active"||!r.paidConfirmed||(r.licenseExpiresAt&&Date.parse(r.licenseExpiresAt)<=Date.now()))return null;
 await env.DB.prepare("UPDATE identity_sessions SET last_seen_at=? WHERE session_id=?").bind(now,r.sessionId).run();return r;
}
function identityCanManage(c){return!!c&&["owner","administrator"].includes(c.role);}
async function identityCreateSession(env,tenantId,userId,deviceHash=null){
 const token=b64u(crypto.getRandomValues(new Uint8Array(32))),now=new Date(),expiresAt=new Date(now.getTime()+12*3600000).toISOString();
 await env.DB.prepare("INSERT INTO identity_sessions(session_id,tenant_id,user_id,token_hash,device_hash,created_at,expires_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(),tenantId,userId,await digest(token),deviceHash,now.toISOString(),expiresAt,now.toISOString()).run();return{token,expiresAt};
}
async function identityRoute(req,env,url,path){
 let d={};if(["POST","PATCH","PUT"].includes(req.method)){try{d=await body(req)}catch{return json({error:"JSON invalide."},400)}}
 if(path==="/v1/identity/status"&&req.method==="POST"){
  const p=await identityLicenseProof(d,env);if(p.error)return json({error:p.error},p.status);
  const t=await env.DB.prepare("SELECT tenant_id AS tenantId,display_name AS displayName,multi_user_enabled AS multiUserEnabled,multi_store_enabled AS multiStoreEnabled,status FROM identity_tenants WHERE product_id=? AND license_id=?").bind(p.productId,p.licenseId).first();
  return json({configured:!!t,tenant:t?{...t,multiUserEnabled:!!t.multiUserEnabled,multiStoreEnabled:!!t.multiStoreEnabled}:null});
 }
 if(path==="/v1/identity/bootstrap"&&req.method==="POST"){
  const p=await identityLicenseProof(d,env);if(p.error)return json({error:p.error},p.status);
  const tenantName=String(d.tenantName||"").trim(),username=identityUsername(d.username),displayName=String(d.displayName||"").trim();
  if(tenantName.length<2||tenantName.length>100||username.length<3||username.length>40||!/^[\p{L}\p{N}._-]+$/u.test(username)||displayName.length<2||displayName.length>80||!identityValidPassword(d.password))return json({error:"Nom du commerce, identifiant, nom affiché ou mot de passe invalide (10 caractères minimum)."},400);
  if(await env.DB.prepare("SELECT tenant_id FROM identity_tenants WHERE product_id=? AND license_id=?").bind(p.productId,p.licenseId).first())return json({error:"Espace déjà initialisé. Connectez-vous avec le compte propriétaire."},409);
  const now=new Date().toISOString(),tenantId=crypto.randomUUID(),userId=crypto.randomUUID(),membershipId=crypto.randomUUID(),storeId=crypto.randomUUID(),pass=await identityNewPassword(d.password);
  try{await env.DB.batch([
   env.DB.prepare("INSERT INTO identity_tenants(tenant_id,product_id,license_id,display_name,multi_user_enabled,multi_store_enabled,status,created_at,updated_at) VALUES(?,?,?,?,?,?, 'active',?,?)").bind(tenantId,p.productId,p.licenseId,tenantName,d.multiUserEnabled===true?1:0,d.multiStoreEnabled===true?1:0,now,now),
   env.DB.prepare("INSERT INTO identity_users(user_id,tenant_id,username,username_normalized,display_name,password_hash,password_salt,password_iterations,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?, 'active',?,?)").bind(userId,tenantId,username,username.toLocaleLowerCase("und"),displayName,pass.hash,pass.salt,pass.iterations,now,now),
   env.DB.prepare("INSERT INTO identity_memberships(membership_id,tenant_id,user_id,role,status,created_at,updated_at) VALUES(?,?,?,'owner','active',?,?)").bind(membershipId,tenantId,userId,now,now),
   env.DB.prepare("INSERT INTO identity_stores(store_id,tenant_id,store_code,name,status,created_at,updated_at) VALUES(?,?, 'PRINCIPAL',?,'active',?,?)").bind(storeId,tenantId,tenantName,now,now),
   env.DB.prepare("INSERT INTO identity_membership_stores(tenant_id,membership_id,store_id,created_at) VALUES(?,?,?,?)").bind(tenantId,membershipId,storeId,now)
  ])}catch{return json({error:"Initialisation impossible. Vérifiez que la migration D1 0009 est appliquée."},409)}
  try { await env.DB.prepare("INSERT OR IGNORE INTO cloud_snapshots(access_id,product_id,resource,revision,payload,updated_at) SELECT access_id,product_id,?,revision,payload,updated_at FROM cloud_snapshots WHERE access_id=? AND product_id=? AND resource='default'").bind("store_"+storeId,p.licenseId,p.productId).run(); } catch {}
  await identityAudit(env,tenantId,userId,"tenant.bootstrap","tenant",tenantId,storeId,{multiUserEnabled:d.multiUserEnabled===true,multiStoreEnabled:d.multiStoreEnabled===true});
  const s=await identityCreateSession(env,tenantId,userId,p.installationHash);
  return json({ok:true,tenant:{tenantId,displayName:tenantName,multiUserEnabled:d.multiUserEnabled===true,multiStoreEnabled:d.multiStoreEnabled===true},user:{userId,username,displayName,role:"owner"},store:{storeId,name:tenantName,code:"PRINCIPAL"},sessionToken:s.token,expiresAt:s.expiresAt},201);
 }
 if(path==="/v1/identity/login"&&req.method==="POST"){
  const productId=String(d.productId||"").trim().toUpperCase(),tenantId=String(d.tenantId||"").trim(),username=identityUsername(d.username);
  if(!validId(productId)||tenantId.length<20||username.length<3||typeof d.password!=="string"||d.password.length>128)return json({error:"Identifiants invalides."},400);
  const usernameHash=await digest(tenantId+":"+username.toLocaleLowerCase("und")),bucket=Math.floor(Date.now()/900000);
  const attempts=await env.DB.prepare("SELECT failures FROM identity_login_attempts WHERE tenant_id=? AND username_hash=? AND bucket=?").bind(tenantId,usernameHash,bucket).first();
  if(Number(attempts?.failures||0)>=5)return json({error:"Trop de tentatives. Réessayez dans 15 minutes."},429);
  const r=await env.DB.prepare("SELECT u.user_id AS userId,u.tenant_id AS tenantId,u.username,u.display_name AS displayName,u.password_hash AS passwordHash,u.password_salt AS passwordSalt,u.status AS userStatus,m.role,m.membership_id AS membershipId,m.status AS membershipStatus,t.product_id AS productId,t.display_name AS tenantName,t.multi_user_enabled AS multiUserEnabled,t.multi_store_enabled AS multiStoreEnabled,t.status AS tenantStatus,l.status AS licenseStatus,l.paid_confirmed AS paidConfirmed,l.expires_at AS licenseExpiresAt FROM identity_users u JOIN identity_memberships m ON m.tenant_id=u.tenant_id AND m.user_id=u.user_id JOIN identity_tenants t ON t.tenant_id=u.tenant_id JOIN licenses l ON l.id=t.license_id AND l.product_id=t.product_id WHERE u.tenant_id=? AND t.product_id=? AND u.username_normalized=? LIMIT 1").bind(tenantId,productId,username.toLocaleLowerCase("und")).first();
  let passwordOk=false;
  if(r&&r.userStatus==="active"&&r.membershipStatus==="active"&&r.tenantStatus==="active"&&r.licenseStatus==="active"&&r.paidConfirmed&&(!r.licenseExpiresAt||Date.parse(r.licenseExpiresAt)>Date.now())){
   const actual=await identityPassword(d.password,from64u(r.passwordSalt));passwordOk=safeEqual(actual,r.passwordHash);
  }
  if(!passwordOk){
   const attempt=await env.DB.prepare("INSERT INTO identity_login_attempts(tenant_id,username_hash,bucket,failures) VALUES(?,?,?,1) ON CONFLICT(tenant_id,username_hash,bucket) DO UPDATE SET failures=failures+1 RETURNING failures").bind(tenantId,usernameHash,bucket).first();
   return json({error:Number(attempt?.failures||0)>=5?"Trop de tentatives. Réessayez dans 15 minutes.":"Identifiant ou mot de passe incorrect."},Number(attempt?.failures||0)>=5?429:401);
  }
  await env.DB.prepare("DELETE FROM identity_login_attempts WHERE tenant_id=? AND username_hash=?").bind(tenantId,usernameHash).run();
  const s=await identityCreateSession(env,tenantId,r.userId,typeof d.deviceHash==="string"?d.deviceHash.slice(0,128):null),now=new Date().toISOString();
  await env.DB.prepare("UPDATE identity_users SET last_login_at=?,updated_at=? WHERE tenant_id=? AND user_id=?").bind(now,now,tenantId,r.userId).run();
  await identityAudit(env,tenantId,r.userId,"user.login","user",r.userId);
  const stores=["owner","administrator"].includes(r.role)?await env.DB.prepare("SELECT store_id AS storeId,store_code AS code,name FROM identity_stores WHERE tenant_id=? AND status='active' ORDER BY name").bind(tenantId).all():await env.DB.prepare("SELECT s.store_id AS storeId,s.store_code AS code,s.name FROM identity_stores s JOIN identity_membership_stores ms ON ms.tenant_id=s.tenant_id AND ms.store_id=s.store_id WHERE ms.tenant_id=? AND ms.membership_id=? AND s.status='active' ORDER BY s.name").bind(tenantId,r.membershipId).all();
  return json({ok:true,tenant:{tenantId,displayName:r.tenantName,multiUserEnabled:!!r.multiUserEnabled,multiStoreEnabled:!!r.multiStoreEnabled},user:{userId:r.userId,username:r.username,displayName:r.displayName,role:r.role},stores:stores.results||[],sessionToken:s.token,expiresAt:s.expiresAt});
 }
 if(path==="/v1/identity/logout"&&req.method==="POST"){
  const c=await identitySession(req,env);if(!c)return json({error:"Session invalide ou expirée."},401);
  await env.DB.prepare("UPDATE identity_sessions SET revoked_at=? WHERE session_id=?").bind(new Date().toISOString(),c.sessionId).run();await identityAudit(env,c.tenantId,c.userId,"user.logout","user",c.userId);return json({ok:true});
 }
 const c=await identitySession(req,env);if(!c)return json({error:"Session utilisateur requise ou expirée."},401);
 if(path==="/v1/identity/me"&&req.method==="GET"){
  const stores=identityCanManage(c)?await env.DB.prepare("SELECT store_id AS storeId,store_code AS code,name FROM identity_stores WHERE tenant_id=? AND status='active' ORDER BY name").bind(c.tenantId).all():await env.DB.prepare("SELECT s.store_id AS storeId,s.store_code AS code,s.name FROM identity_stores s JOIN identity_membership_stores ms ON ms.tenant_id=s.tenant_id AND ms.store_id=s.store_id WHERE ms.tenant_id=? AND ms.membership_id=? AND s.status='active' ORDER BY s.name").bind(c.tenantId,c.membershipId).all();
  return json({tenant:{tenantId:c.tenantId,displayName:c.tenantDisplayName,multiUserEnabled:!!c.multiUserEnabled,multiStoreEnabled:!!c.multiStoreEnabled},user:{userId:c.userId,username:c.username,displayName:c.displayName,role:c.role},stores:stores.results||[],expiresAt:c.expiresAt});
 }
 if(path==="/v1/identity/users"&&req.method==="GET"){
  if(!identityCanManage(c))return json({error:"Droit administrateur requis."},403);
  const r=await env.DB.prepare("SELECT u.user_id AS userId,u.username,u.display_name AS displayName,u.status,m.role,u.created_at AS createdAt,u.last_login_at AS lastLoginAt FROM identity_users u JOIN identity_memberships m ON m.tenant_id=u.tenant_id AND m.user_id=u.user_id WHERE u.tenant_id=? ORDER BY u.created_at").bind(c.tenantId).all();return json({items:r.results||[]});
 }
 if(path==="/v1/identity/users"&&req.method==="POST"){
  if(!identityCanManage(c))return json({error:"Droit administrateur requis."},403);if(!c.multiUserEnabled)return json({error:"Option multi-utilisateur désactivée."},409);
  const username=identityUsername(d.username),displayName=String(d.displayName||"").trim(),role=String(d.role||"salesperson"),ids=Array.isArray(d.storeIds)?[...new Set(d.storeIds.map(String))]:[];
  if(username.length<3||username.length>40||!/^[\p{L}\p{N}._-]+$/u.test(username)||displayName.length<2||displayName.length>80||!identityValidPassword(d.password)||!IDENTITY_ROLES.has(role)||role==="owner"||(c.role!=="owner"&&role==="administrator")||!ids.length)return json({error:"Identifiant, mot de passe, rôle ou boutiques invalides."},400);
  const q="SELECT store_id FROM identity_stores WHERE tenant_id=? AND status='active' AND store_id IN ("+ids.map(()=>"?").join(",")+")";
  const allowed=await env.DB.prepare(q).bind(c.tenantId,...ids).all();if((allowed.results||[]).length!==ids.length)return json({error:"Boutique inconnue ou inactive."},400);
  const p=await identityNewPassword(d.password),uid=crypto.randomUUID(),mid=crypto.randomUUID(),now=new Date().toISOString();
  try{await env.DB.batch([
   env.DB.prepare("INSERT INTO identity_users(user_id,tenant_id,username,username_normalized,display_name,password_hash,password_salt,password_iterations,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?, 'active',?,?)").bind(uid,c.tenantId,username,username.toLocaleLowerCase("und"),displayName,p.hash,p.salt,p.iterations,now,now),
   env.DB.prepare("INSERT INTO identity_memberships(membership_id,tenant_id,user_id,role,status,created_at,updated_at) VALUES(?,?,?,?,'active',?,?)").bind(mid,c.tenantId,uid,role,now,now),
   ...ids.map(id=>env.DB.prepare("INSERT INTO identity_membership_stores(tenant_id,membership_id,store_id,created_at) VALUES(?,?,?,?)").bind(c.tenantId,mid,id,now))
  ])}catch{return json({error:"Création impossible : identifiant déjà utilisé ou contrainte de données."},409)}
  await identityAudit(env,c.tenantId,c.userId,"user.create","user",uid,null,{role,storeIds:ids});return json({ok:true,user:{userId:uid,username,displayName,role,status:"active",storeIds:ids}},201);
 }
 const ur=path.match(/^\/v1\/identity\/users\/([0-9a-f-]{36})$/i);
 if(ur&&req.method==="PATCH"){
  if(!identityCanManage(c))return json({error:"Droit administrateur requis."},403);
  const t=await env.DB.prepare("SELECT role FROM identity_memberships WHERE tenant_id=? AND user_id=?").bind(c.tenantId,ur[1]).first();if(!t)return json({error:"Utilisateur introuvable."},404);
  if(t.role==="owner"||(c.role!=="owner"&&t.role==="administrator"))return json({error:"Ce compte ne peut pas être modifié."},403);
  if(d.status!==undefined&&!["active","disabled"].includes(d.status))return json({error:"État invalide."},400);
  if(d.role!==undefined&&(!IDENTITY_ROLES.has(d.role)||d.role==="owner"||(c.role!=="owner"&&d.role==="administrator")))return json({error:"Rôle invalide."},400);
  const now=new Date().toISOString();if(d.status!==undefined)await env.DB.prepare("UPDATE identity_users SET status=?,updated_at=? WHERE tenant_id=? AND user_id=?").bind(d.status,now,c.tenantId,ur[1]).run();
  if(d.role!==undefined)await env.DB.prepare("UPDATE identity_memberships SET role=?,updated_at=? WHERE tenant_id=? AND user_id=?").bind(d.role,now,c.tenantId,ur[1]).run();
  if(d.status==="disabled")await env.DB.prepare("UPDATE identity_sessions SET revoked_at=? WHERE tenant_id=? AND user_id=? AND revoked_at IS NULL").bind(now,c.tenantId,ur[1]).run();
  await identityAudit(env,c.tenantId,c.userId,"user.update","user",ur[1],null,{status:d.status||null,role:d.role||null});return json({ok:true});
 }
 if(path==="/v1/identity/stores"&&req.method==="GET"){
  const q=identityCanManage(c)
   ?await env.DB.prepare("SELECT store_id AS storeId,store_code AS code,name,status,created_at AS createdAt FROM identity_stores WHERE tenant_id=? ORDER BY name").bind(c.tenantId).all()
   :await env.DB.prepare("SELECT s.store_id AS storeId,s.store_code AS code,s.name,s.status,s.created_at AS createdAt FROM identity_stores s JOIN identity_membership_stores ms ON ms.tenant_id=s.tenant_id AND ms.store_id=s.store_id WHERE ms.tenant_id=? AND ms.membership_id=? ORDER BY s.name").bind(c.tenantId,c.membershipId).all();
  return json({items:q.results||[]});
 }
 if(path==="/v1/identity/stores"&&req.method==="POST"){
  if(!identityCanManage(c))return json({error:"Droit administrateur requis."},403);if(!c.multiStoreEnabled)return json({error:"Option multi-boutique désactivée."},409);
  const name=String(d.name||"").trim(),code=String(d.code||"").trim().toUpperCase().replace(/[^A-Z0-9_-]/g,"_");if(name.length<2||name.length>100||code.length<2||code.length>24)return json({error:"Nom ou code boutique invalide."},400);
  const sid=crypto.randomUUID(),now=new Date().toISOString();try{await env.DB.prepare("INSERT INTO identity_stores(store_id,tenant_id,store_code,name,status,created_at,updated_at) VALUES(?,?,?,?,'active',?,?)").bind(sid,c.tenantId,code,name,now,now).run()}catch{return json({error:"Code boutique déjà utilisé."},409)}
  await env.DB.prepare("INSERT INTO identity_membership_stores(tenant_id,membership_id,store_id,created_at) VALUES(?,?,?,?)").bind(c.tenantId,c.membershipId,sid,now).run();await identityAudit(env,c.tenantId,c.userId,"store.create","store",sid,sid,{code,name});return json({ok:true,store:{storeId:sid,code,name,status:"active"}},201);
 }
 const ar=path.match(/^\/v1\/identity\/users\/([0-9a-f-]{36})\/stores$/i);
 if(ar&&req.method==="PUT"){
  if(!identityCanManage(c))return json({error:"Droit administrateur requis."},403);
  const t=await env.DB.prepare("SELECT membership_id AS membershipId,role FROM identity_memberships WHERE tenant_id=? AND user_id=?").bind(c.tenantId,ar[1]).first();if(!t||t.role==="owner")return json({error:"Utilisateur introuvable ou propriétaire non modifiable."},404);
  const ids=Array.isArray(d.storeIds)?[...new Set(d.storeIds.map(String))]:[];if(!ids.length)return json({error:"Au moins une boutique est requise."},400);
  const q="SELECT store_id FROM identity_stores WHERE tenant_id=? AND status='active' AND store_id IN ("+ids.map(()=>"?").join(",")+")";
  const st=await env.DB.prepare(q).bind(c.tenantId,...ids).all();if((st.results||[]).length!==ids.length)return json({error:"Boutique inconnue ou inactive."},400);
  const now=new Date().toISOString();await env.DB.prepare("DELETE FROM identity_membership_stores WHERE tenant_id=? AND membership_id=?").bind(c.tenantId,t.membershipId).run();
  await env.DB.batch(ids.map(id=>env.DB.prepare("INSERT INTO identity_membership_stores(tenant_id,membership_id,store_id,created_at) VALUES(?,?,?,?)").bind(c.tenantId,t.membershipId,id,now)));
  await identityAudit(env,c.tenantId,c.userId,"user.stores.assign","user",ar[1],null,{storeIds:ids});return json({ok:true,storeIds:ids});
 }
 if(path==="/v1/identity/overview"&&req.method==="GET"){
  if(!identityCanManage(c))return json({error:"Vue consolidée réservée au propriétaire et à l’administrateur."},403);
  const stores=await env.DB.prepare("SELECT store_id AS storeId,store_code AS code,name FROM identity_stores WHERE tenant_id=? AND status='active' ORDER BY name").bind(c.tenantId).all();
  const items=[];
  for(const store of stores.results||[]){
   const row=await env.DB.prepare("SELECT payload,updated_at AS updatedAt FROM cloud_snapshots WHERE access_id=? AND product_id=? AND resource=?").bind(c.licenseId,c.productId,"store_"+store.storeId).first();
   let snapshot={};try{snapshot=row?.payload?JSON.parse(row.payload):{}}catch{snapshot={}}
   const products=Array.isArray(snapshot.products)?snapshot.products:[],transactions=Array.isArray(snapshot.transactions)?snapshot.transactions:[];
   const sales=transactions.filter(x=>x?.type==="sale"),salesTotal=sales.reduce((a,x)=>a+Number(x.total??x.amount??0),0);
   const collected=sales.reduce((a,x)=>a+Number(x.paid??x.amount??0),0);
   items.push({...store,productCount:products.length,stockUnits:products.reduce((a,x)=>a+Math.max(0,Number(x.qty)||0),0),stockValue:products.reduce((a,x)=>a+Math.max(0,Number(x.qty)||0)*Math.max(0,Number(x.cost)||0),0),salesCount:sales.length,salesTotal,collected,receivables:Math.max(0,salesTotal-collected),transactionCount:transactions.length,updatedAt:row?.updatedAt||null});
  }
  const totals=items.reduce((a,x)=>({storeCount:a.storeCount+1,productCount:a.productCount+x.productCount,stockUnits:a.stockUnits+x.stockUnits,stockValue:a.stockValue+x.stockValue,salesCount:a.salesCount+x.salesCount,salesTotal:a.salesTotal+x.salesTotal,collected:a.collected+x.collected,receivables:a.receivables+x.receivables,transactionCount:a.transactionCount+x.transactionCount}),{storeCount:0,productCount:0,stockUnits:0,stockValue:0,salesCount:0,salesTotal:0,collected:0,receivables:0,transactionCount:0});
  return json({items,totals,checkedAt:new Date().toISOString()});
 }
 if(path==="/v1/identity/audit"&&req.method==="GET"){
  if(!identityCanManage(c))return json({error:"Droit administrateur requis."},403);
  const limit=Math.max(1,Math.min(200,Number(url.searchParams.get("limit"))||100));
  const r=await env.DB.prepare("SELECT a.event_id AS eventId,a.actor_user_id AS actorUserId,u.username AS actorUsername,a.action,a.target_type AS targetType,a.target_id AS targetId,a.store_id AS storeId,a.metadata_json AS metadata,a.created_at AS createdAt FROM identity_audit_log a LEFT JOIN identity_users u ON u.tenant_id=a.tenant_id AND u.user_id=a.actor_user_id WHERE a.tenant_id=? ORDER BY a.created_at DESC LIMIT ?").bind(c.tenantId,limit).all();
  return json({items:(r.results||[]).map(x=>({...x,metadata:(()=>{try{return JSON.parse(x.metadata||"{}")}catch{return {}}})()}))});
 }
 return json({error:"Route identité inconnue."},404);
}

async function handle(req, env) {
  const url = new URL(req.url), path = url.pathname.replace(/\/$/, "") || "/";
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (path === "/health" && req.method === "GET") return json({ ok: true, service: "AppForge License API", time: new Date().toISOString() });
  if (path === "/v1/config" && req.method === "GET") return json({ publicKey: await publicKey(env), protocol: "appforge-license-v1" });
  if (path.startsWith("/v1/identity/")) return identityRoute(req, env, url, path);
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
    try { await env.DB.prepare("INSERT INTO products(product_id,name,status,created_at) VALUES(?,?, 'active',?)").bind(productId, name, new Date().toISOString()).run(); }
    catch { return json({ error: "Cet identifiant d’application existe déjà." }, 409); }
    return json({ ok: true, productId, name }, 201);
  }
  if (!path.startsWith("/admin/")) return json({ error: "Route inconnue." }, 404);
  if (!(await auth(req, env))) return json({ error: "Accès administrateur refusé." }, 401);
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
    try { await env.DB.prepare("INSERT INTO products(product_id,name,status,created_at) VALUES(?,?, 'active',?)").bind(productId, name, new Date().toISOString()).run(); }
    catch { return json({ error: "Cet identifiant d’application existe déjà." }, 409); }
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
    const { results = [] } = await env.DB.prepare("SELECT l.id,l.product_id AS productId,l.customer_name AS customerName,l.customer_email AS customerEmail,l.status,COALESCE(l.license_type,l.plan) AS plan,l.max_devices AS maxDevices,l.expires_at AS expiresAt,l.payment_reference AS paymentReference,l.created_at AS createdAt,(SELECT COUNT(*) FROM activations a WHERE a.license_id=l.id) AS activations FROM licenses l WHERE l.id NOT IN (SELECT license_id FROM deleted_licenses) AND (?='' OR l.product_id=?) ORDER BY l.created_at DESC LIMIT 500").bind(productId, productId).all();
    return json({ items: results });
  }
  if (path === "/admin/licenses" && req.method === "POST") {
    const d = await body(req), productId = String(d.productId || "").trim().toUpperCase(), customerName = String(d.customerName || "").trim(), owner = d.plan === "owner", internalTest = d.plan === "test_day", plan = ["test_day","monthly","annual","lifetime","owner"].includes(d.plan) ? d.plan : "", paymentReference = String(d.paymentReference || "").trim(), maxDevices = Math.min(10, Math.max(1, Number(d.maxDevices) || 1));
    if (!validId(productId) || customerName.length < 2 || !plan || (owner ? paymentReference !== "OWNER-TEST" : internalTest ? paymentReference !== "INTERNAL-TEST" : (!paymentReference || d.paymentConfirmed !== true))) return json({ error: "Application, client, type de licence et référence valide sont obligatoires. Le paiement doit être confirmé pour une licence client." }, 400);
    const product = await env.DB.prepare("SELECT product_id FROM products WHERE product_id=? AND status='active'").bind(productId).first();
    if (!product) return json({ error: "Application inconnue ou inactive." }, 404);
    const code = codeValue(), codeHash = await digest(`${env.CODE_HASH_PEPPER || ""}:${code}`), id = crypto.randomUUID(), now = new Date().toISOString();
    const durationDays = { test_day: 1, monthly: 30, annual: 365 }[plan];
    const expiresAt = durationDays ? new Date(Date.now() + durationDays * 86400000).toISOString() : null;
    const dbPlan = ["lifetime","owner"].includes(plan) ? "lifetime" : "annual";
    await env.DB.prepare("INSERT INTO licenses(id,product_id,customer_name,customer_email,code_hash,status,paid_confirmed,plan,max_devices,expires_at,payment_reference,created_at,license_type) VALUES(?,?,?,?,?,'active',1,?,?,?,?,?,?)").bind(id, productId, customerName, String(d.customerEmail || "").slice(0,160), codeHash, dbPlan, maxDevices, expiresAt, paymentReference.slice(0,100), now, plan).run();
    return json({ ok: true, id, productId, customerName, code, plan, maxDevices, expiresAt, createdAt: now, cloudEnabled: true, cloudAvailableAfterActivation: true }, 201);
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
export default { async fetch(req, env) { try { return await handle(req, env); } catch (err) { return json({ error: "Erreur serveur. Vérifiez la configuration du service." }, 500); } } };
