import {test} from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import fs from 'node:fs';
const {default:worker}=await import('../src/index.js');
async function fixture(){const sql=new DatabaseSync(':memory:');const dir=new URL('../migrations/',import.meta.url);for(const file of fs.readdirSync(dir).filter(f=>f.endsWith('.sql')).sort())sql.exec(fs.readFileSync(new URL(file,dir),'utf8'));const DB={prepare(q){let b=[];return{bind(...v){b=v;return this},async first(){return sql.prepare(q).get(...b)||null},async all(){return{results:sql.prepare(q).all(...b)}},async run(){return{meta:{changes:Number(sql.prepare(q).run(...b).changes)}}}}},async batch(items){return Promise.all(items.map(x=>x.run()))}};const keys=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);const env={DB,ADMIN_API_TOKEN:crypto.randomUUID(),CODE_HASH_PEPPER:crypto.randomUUID(),LICENSE_SIGNING_PRIVATE_JWK:JSON.stringify(await crypto.subtle.exportKey('jwk',keys.privateKey)),BM_OWNER_PRODUCT_ID:'APPFORGE-STUDIO'};
const call=async(path,method='GET',body,token)=>{const r=await worker.fetch(new Request('https://qa.test'+path,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(body?{body:JSON.stringify(body)}:{})}),env);return{status:r.status,body:await r.json()}};const admin=(p,m,b)=>call(p,m,b,env.ADMIN_API_TOKEN);await admin('/admin/apps','POST',{productId:'CPV-HEBDO',name:'Synthetic CPV fixture'});const create=async(maxDevices=2)=>{const r=await admin('/admin/licenses','POST',{productId:'CPV-HEBDO',customerName:'Synthetic QA no real payment',paymentReference:'SYNTHETIC-NOT-MVOLA',paymentConfirmed:true,plan:'annual',maxDevices});assert.equal(r.status,201);return r.body};const activate=(l,device)=>call('/v1/activate','POST',{productId:'CPV-HEBDO',code:l.code,installationId:device});return{sql,env,call,admin,create,activate};}
const path=resource=>'/v1/cloud/snapshot?resource='+resource;
test('Per-license Cloud permissions, atomic storage and daily request quotas, expiry and isolation (synthetic SQLite)',async()=>{const s=await fixture();try{const l=await s.create(),activation=await s.activate(l,'synthetic-authorized-device');assert.equal(activation.status,200);const token=activation.body.cloudAccess.token;
const quota=await s.admin('/admin/licenses/'+l.id+'/cloud','PATCH',{enabled:true,maxBytes:1024,requestsDay:100});assert.equal(quota.status,200);
const writes=await Promise.all(['one','two'].map(r=>s.call(path(r),'PUT',{expectedRevision:0,snapshot:{data:'x'.repeat(700)}},token)));assert.deepEqual(writes.map(r=>r.status).sort(),[200,413]);assert.equal(s.sql.prepare('SELECT COUNT(*) n FROM cloud_snapshots').get().n,1);assert.ok(s.sql.prepare('SELECT SUM(length(CAST(payload AS BLOB))) n FROM cloud_snapshots').get().n<=1024);
const existing=writes[0].status===200?'one':'two';assert.equal((await s.call(path(existing),'PUT',{expectedRevision:0,snapshot:{different:true}},token)).status,409);
await s.admin('/admin/licenses/'+l.id+'/cloud','PATCH',{enabled:false,maxBytes:1024,requestsDay:100});assert.equal((await s.call(path(existing),'GET',null,token)).status,403);assert.equal((await s.call('/v1/cloud/token','POST',{productId:'CPV-HEBDO',installationId:'synthetic-authorized-device',licenseToken:activation.body.token})).status,403);
const disabledActivation=await s.activate(l,'synthetic-authorized-device');assert.equal(disabledActivation.status,200);assert.equal(disabledActivation.body.cloudAccess.enabled,false);assert.equal(disabledActivation.body.cloudAccess.token,undefined);
await s.admin('/admin/licenses/'+l.id+'/cloud','PATCH',{enabled:true,maxBytes:1024,requestsDay:1});s.sql.prepare('DELETE FROM cloud_usage_daily').run();assert.equal((await s.call(path(existing),'GET',null,token)).status,200);assert.equal((await s.call(path(existing),'GET',null,token)).status,429);
const other=await s.create(),otherA=await s.activate(other,'synthetic-other-license-device');assert.equal((await s.call(path(existing),'GET',null,otherA.body.cloudAccess.token)).body.snapshot,null);
assert.equal((await s.call('/admin/licenses/'+l.id+'/cloud','PATCH',{enabled:true,maxBytes:2000,requestsDay:10})).status,401);
s.sql.prepare("UPDATE licenses SET expires_at='2020-01-01T00:00:00Z' WHERE id=?").run(l.id);assert.equal((await s.call(path(existing),'GET',null,token)).status,403);
}finally{s.sql.close();}});
test('Revoking a licence immediately blocks existing Cloud tokens and future token renewal',async()=>{const s=await fixture();try{const l=await s.create(),device='synthetic-revoked-license-device',activation=await s.activate(l,device);assert.equal(activation.status,200);const token=activation.body.cloudAccess.token;assert.ok(token);assert.equal((await s.call(path('revocation-probe'),'PUT',{expectedRevision:0,snapshot:{synthetic:true}},token)).status,200);s.sql.prepare("UPDATE licenses SET status='revoked' WHERE id=?").run(l.id);const status=await s.call('/v1/status','POST',{productId:'CPV-HEBDO',token:activation.body.token,installationId:device});assert.equal(status.status,403);assert.equal((await s.call(path('revocation-probe'),'GET',null,token)).status,403);const renewal=await s.call('/v1/cloud/token','POST',{productId:'CPV-HEBDO',installationId:device,licenseToken:activation.body.token});assert.equal(renewal.status,403);}finally{s.sql.close();}});

test('Concurrent device activations cannot exceed max_devices',async()=>{const s=await fixture();try{const l=await s.create(1);const responses=await Promise.all(['synthetic-device-one','synthetic-device-two'].map(id=>s.activate(l,id)));assert.deepEqual(responses.map(x=>x.status).sort(),[200,403]);assert.equal(s.sql.prepare('SELECT COUNT(*) n FROM activations WHERE license_id=?').get(l.id).n,1);}finally{s.sql.close();}});

test('Authorized license can delete its cloud snapshot without affecting another resource',async()=>{const s=await fixture();try{const l=await s.create(),activation=await s.activate(l,'synthetic-delete-device');assert.equal(activation.status,200);const token=activation.body.cloudAccess.token;await s.admin('/admin/licenses/'+l.id+'/cloud','PATCH',{enabled:true,maxBytes:2048,requestsDay:50});assert.equal((await s.call(path('default'),'PUT',{expectedRevision:0,snapshot:{encrypted:'fixture-ciphertext'}},token)).status,200);const deleted=await s.call(path('default'),'DELETE',null,token);assert.equal(deleted.status,200);assert.equal(deleted.body.ok,true);assert.equal(deleted.body.deleted,1);assert.equal((await s.call(path('default'),'GET',null,token)).body.snapshot,null);assert.equal((await s.call(path('other-resource'),'GET',null,token)).body.snapshot,null);}finally{s.sql.close();}});

test('Product Cloud policy is provisioned for new apps and missing policy fails closed', async () => {
  const s = await fixture();
  try {
    const license = await s.create();
    const policy = s.sql.prepare('SELECT cloud_enabled,collaboration_enabled,max_users,workspace_enabled FROM product_cloud_policies WHERE product_id=?').get('CPV-HEBDO');
    assert.equal(policy.cloud_enabled, 1);
    assert.equal(policy.collaboration_enabled, 0);
    assert.equal(policy.max_users, 1);
    assert.equal(policy.workspace_enabled, 0);
    s.sql.prepare('DELETE FROM product_cloud_policies WHERE product_id=?').run('CPV-HEBDO');
    const activation = await s.activate(license, 'synthetic-missing-policy-device');
    assert.equal(activation.status, 200);
    assert.equal(activation.body.cloudAccess.enabled, false);
    assert.equal(activation.body.cloudAccess.token, undefined);
  } finally { s.sql.close(); }
});

test('Unavailable product Cloud policy table fails closed', async () => {
  const s = await fixture();
  try {
    const license = await s.create();
    s.sql.exec('DROP TABLE product_cloud_policies');
    const activation = await s.activate(license, 'synthetic-unavailable-policy-device');
    assert.equal(activation.status, 200);
    assert.equal(activation.body.cloudAccess.enabled, false);
    assert.equal(activation.body.cloudAccess.token, undefined);
  } finally { s.sql.close(); }
});

test('Trial Cloud token renewals consume the per-installation daily request quota',async()=>{const s=await fixture();try{const device='synthetic-trial-quota-device';const trial=await s.call('/v1/trial','POST',{productId:'CPV-HEBDO',installationId:device});assert.equal(trial.status,200);const claims=JSON.parse(Buffer.from(trial.body.token.split('.')[0],'base64url').toString('utf8'));const accessId='trial:'+claims.install;const day=new Date().toISOString().slice(0,10);s.sql.prepare('INSERT INTO cloud_usage_daily(access_id,product_id,day,requests) VALUES(?,?,?,999)').run(accessId,'CPV-HEBDO',day);const payload={productId:'CPV-HEBDO',installationId:device,licenseToken:trial.body.token};const allowed=await s.call('/v1/cloud/token','POST',payload);assert.equal(allowed.status,200);const blocked=await s.call('/v1/cloud/token','POST',payload);assert.equal(blocked.status,429);assert.equal(s.sql.prepare('SELECT requests FROM cloud_usage_daily WHERE access_id=? AND product_id=? AND day=?').get(accessId,'CPV-HEBDO',day).requests,1000);}finally{s.sql.close();}});

test('PASSKEEP Cloud accepts the legacy schema during migration and validates v2 envelopes strictly',async()=>{const s=await fixture();try{await s.admin('/admin/apps','POST',{productId:'PASSKEEP',name:'Synthetic Passkeep'});const trial=await s.call('/v1/trial','POST',{productId:'PASSKEEP',installationId:'synthetic-passkeep-v2-schema-device'});assert.equal(trial.status,200);const token=trial.body.cloudAccess.token;const valid={schema:2,appId:'passkeep',crypto:{cipher:'AES-256-GCM',version:2},vault:{version:2,cipher:'AES-256-GCM',iv:'AAAAAAAAAAAAAAAA',ciphertext:'AAAAAAAAAAAAAAAAAAAAAA=='},recoveryEnvelope:{version:2,cipher:'AES-256-GCM',purpose:'recovery',iv:'AAAAAAAAAAAAAAAA',ciphertext:'AAAAAAAAAAAAAAAAAAAAAA=='}};assert.equal((await s.call(path('v2'),'PUT',{expectedRevision:0,snapshot:valid},token)).status,200);assert.equal((await s.call(path('v2'),'PUT',{expectedRevision:1,snapshot:{...valid,recovery:'must-not-leak'}},token)).status,400);assert.equal((await s.call(path('v2'),'PUT',{expectedRevision:1,snapshot:{...valid,vault:{...valid.vault,wrap:'local-envelope'}}},token)).status,400);assert.equal((await s.call(path('v2'),'PUT',{expectedRevision:1,snapshot:{...valid,vault:{...valid.vault,iv:'AA=='}}},token)).status,400);assert.equal((await s.call(path('v2'),'PUT',{expectedRevision:1,snapshot:{...valid,recoveryEnvelope:{...valid.recoveryEnvelope,recoveryKey:'secret'}}},token)).status,400);const legacy={schema:1,appId:'passkeep-v1',vault:{salt:'local-salt',store:'encrypted-v1',recovery:null,wrap:null,authScheme:'pin_v1'}};assert.equal((await s.call(path('legacy'),'PUT',{expectedRevision:0,snapshot:legacy},token)).status,200);assert.equal((await s.call(path('legacy-bad'),'PUT',{expectedRevision:0,snapshot:{...legacy,vault:{...legacy.vault,masterPassword:'leak'}}},token)).status,400);}finally{s.sql.close();}});

test('Commercial license modes are explicit and OWNER MASTER is lifetime with cross-product administration', async () => {
  const s = await fixture();
  try {
    const deniedCollaborative = await s.admin('/admin/licenses', 'POST', {
      productId: 'CPV-HEBDO', customerName: 'Should be blocked',
      paymentReference: 'SYNTHETIC-NOT-MVOLA', paymentConfirmed: true,
      plan: 'annual', licenseMode: 'collaborative', maxDevices: 5
    });
    assert.equal(deniedCollaborative.status, 409);
    const invalidMode = await s.admin('/admin/licenses', 'POST', {
      productId: 'CPV-HEBDO', customerName: 'Invalid mode fixture',
      paymentReference: 'SYNTHETIC-NOT-MVOLA', paymentConfirmed: true,
      plan: 'annual', licenseMode: 'team', maxDevices: 5
    });
    assert.equal(invalidMode.status, 400);
    const policy = await s.admin('/admin/apps/CPV-HEBDO/features', 'PUT', {
      cloudEnabled: true, collaborationEnabled: true, workspaceEnabled: true, maxUsers: 8, maxDevices: 5
    });
    assert.equal(policy.status, 200);
    const collaborative = await s.admin('/admin/licenses', 'POST', {
      productId: 'CPV-HEBDO', customerName: 'Synthetic collaborative customer',
      paymentReference: 'SYNTHETIC-NOT-MVOLA', paymentConfirmed: true,
      plan: 'annual', licenseMode: 'collaborative', maxDevices: 5
    });
    assert.equal(collaborative.status, 201);
    assert.equal(collaborative.body.licenseMode, 'collaborative');
    assert.equal(s.sql.prepare('SELECT license_mode FROM licenses WHERE id=?').get(collaborative.body.id).license_mode, 'collaborative');

    await s.admin('/admin/apps', 'POST', { productId: 'APPFORGE-STUDIO', name: 'AppForge Studio' });
    const owner = await s.admin('/admin/licenses', 'POST', {
      productId: 'APPFORGE-STUDIO', customerName: 'AppForge Owner Master',
      paymentReference: 'OWNER-TEST', plan: 'owner', maxDevices: 10
    });
    assert.equal(owner.status, 201);
    assert.equal(owner.body.licenseMode, 'owner_master');
    assert.equal(owner.body.ownerMaster, true);
    assert.equal(owner.body.expiresAt, null);
    const storedOwner = s.sql.prepare('SELECT license_mode,plan,expires_at FROM licenses WHERE id=?').get(owner.body.id);
    assert.equal(storedOwner.license_mode, 'owner_master');
    assert.equal(storedOwner.plan, 'lifetime');
    assert.equal(storedOwner.expires_at, null);

    const installationId = 'owner-master-device-install-0001';
    const activation = await s.call('/v1/activate', 'POST', {
      productId: 'APPFORGE-STUDIO', code: owner.body.code, installationId
    });
    assert.equal(activation.status, 200);
    const allProducts = await s.call('/v1/admin/products/list', 'POST', {
      installationId, licenseToken: activation.body.token
    });
    assert.equal(allProducts.status, 200);
    assert.ok(allProducts.body.items.some(item => item.productId === 'CPV-HEBDO'));

    // The same OWNER MASTER proof authorizes every protected /admin route,
    // not only the Business Manager product-list endpoint.
    const ownerAdminHeaders = {
      'X-AppForge-Owner-Token': activation.body.token,
      'X-AppForge-Installation-ID': installationId
    };
    for (const adminPath of ['/admin/licenses', '/admin/apps', '/admin/apps/CPV-HEBDO/features']) {
      const response = await worker.fetch(new Request('https://qa.test' + adminPath, { headers: ownerAdminHeaders }), s.env);
      assert.equal(response.status, 200, adminPath + ' should accept OWNER MASTER');
    }
    const ownerPreflight = await worker.fetch(new Request('https://qa.test/admin/licenses', {
      method: 'OPTIONS',
      headers: { Origin: 'https://business-manager.test', 'Access-Control-Request-Headers': 'x-appforge-owner-token,x-appforge-installation-id' }
    }), s.env);
    assert.equal(ownerPreflight.status, 204);
    assert.match(ownerPreflight.headers.get('Access-Control-Allow-Headers') || '', /X-AppForge-Owner-Token/i);
    assert.match(ownerPreflight.headers.get('Access-Control-Allow-Headers') || '', /X-AppForge-Installation-ID/i);

    const normal = await s.admin('/admin/licenses', 'POST', {
      productId: 'APPFORGE-STUDIO', customerName: 'Ordinary customer',
      paymentReference: 'SYNTHETIC-NOT-MVOLA', paymentConfirmed: true,
      plan: 'annual', licenseMode: 'individual', maxDevices: 2
    });
    assert.equal(normal.status, 201);
    const normalInstall = 'ordinary-license-device-0002';
    const normalActivation = await s.call('/v1/activate', 'POST', {
      productId: 'APPFORGE-STUDIO', code: normal.body.code, installationId: normalInstall
    });
    assert.equal(normalActivation.status, 200);
    const deniedAdmin = await worker.fetch(new Request('https://qa.test/admin/licenses', {
      headers: {
        'X-AppForge-Owner-Token': normalActivation.body.token,
        'X-AppForge-Installation-ID': normalInstall
      }
    }), s.env);
    assert.equal(deniedAdmin.status, 401);

    const ownerStatus = await s.call('/v1/status', 'POST', {
      productId: 'APPFORGE-STUDIO', token: activation.body.token, installationId
    });
    assert.equal(ownerStatus.status, 200);
    assert.equal(ownerStatus.body.licenseMode, 'owner_master');
    assert.equal(ownerStatus.body.ownerMaster, true);

    const collabInstall = 'collab-license-device-0003';
    const collabActivation = await s.call('/v1/activate', 'POST', {
      productId: 'CPV-HEBDO', code: collaborative.body.code, installationId: collabInstall
    });
    assert.equal(collabActivation.status, 200);
    const collabStatus = await s.call('/v1/status', 'POST', {
      productId: 'CPV-HEBDO', token: collabActivation.body.token, installationId: collabInstall
    });
    assert.equal(collabStatus.status, 200);
    assert.equal(collabStatus.body.licenseMode, 'collaborative');
    assert.equal(collabStatus.body.ownerMaster, false);

    const forbiddenWrongProduct = await s.admin('/admin/licenses', 'POST', {
      productId: 'CPV-HEBDO', customerName: 'Wrong owner',
      paymentReference: 'OWNER-TEST', plan: 'owner', maxDevices: 10
    });
    assert.equal(forbiddenWrongProduct.status, 400);
  } finally { s.sql.close(); }
});

test('Malformed JSON payloads return HTTP 400 instead of HTTP 500', async () => {
  const s = await fixture();
  try {
    for (const target of ['/v1/activate', '/v1/status', '/v1/trial']) {
      const response = await worker.fetch(new Request('https://qa.test' + target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json'
      }), s.env);
      assert.equal(response.status, 400, target + ' should return 400 on malformed JSON');
    }
    const adminRes = await worker.fetch(new Request('https://qa.test/admin/licenses', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + s.env.ADMIN_API_TOKEN
      },
      body: '{invalid-json'
    }), s.env);
    assert.equal(adminRes.status, 400, '/admin/licenses should return 400 on malformed JSON');
  } finally { s.sql.close(); }
});
