import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import {webcrypto} from 'node:crypto';
globalThis.crypto ||= webcrypto;
const {default:worker}=await import('../src/index.js');
async function fixture(){
 const sql=new DatabaseSync(':memory:');
 const dir=new URL('../migrations/',import.meta.url);
 for(const file of fs.readdirSync(dir).filter(f=>f.endsWith('.sql')).sort())sql.exec(fs.readFileSync(new URL(file,dir),'utf8'));
 const DB={prepare(q){let b=[];return{bind(...v){b=v;return this},async first(){return sql.prepare(q).get(...b)||null},async all(){return{results:sql.prepare(q).all(...b)}},async run(){return{meta:{changes:Number(sql.prepare(q).run(...b).changes)}}}}},async batch(items){return Promise.all(items.map(x=>x.run()))}};
 const keys=await crypto.subtle.generateKey({name:'ECDSA',namedCurve:'P-256'},true,['sign','verify']);
 const env={DB,ADMIN_API_TOKEN:crypto.randomUUID(),CODE_HASH_PEPPER:crypto.randomUUID(),LICENSE_SIGNING_PRIVATE_JWK:JSON.stringify(await crypto.subtle.exportKey('jwk',keys.privateKey))};
 const call=async(path,method='GET',body,token)=>{const r=await worker.fetch(new Request('https://qa.test'+path,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})}),env);return{status:r.status,body:await r.json()}};
 const admin=(p,m,b)=>call(p,m,b,env.ADMIN_API_TOKEN);
 await admin('/admin/apps','POST',{productId:'MADACOMMERCE',name:'Synthetic Mada Commerce'});
 const lic=await admin('/admin/licenses','POST',{productId:'MADACOMMERCE',customerName:'Synthetic identity QA',paymentReference:'SYNTHETIC-IDENTITY-QA',paymentConfirmed:true,plan:'annual',maxDevices:3});
 assert.equal(lic.status,201);
 const installationId='synthetic-mada-commerce-device-001';
 const activation=await call('/v1/activate','POST',{productId:'MADACOMMERCE',code:lic.body.code,installationId});
 assert.equal(activation.status,200);
 const proof={productId:'MADACOMMERCE',installationId,licenseToken:activation.body.token};
 return{sql,call,admin,lic:lic.body,activation:activation.body,proof,close(){sql.close()}};
}
test('Identity bootstrap, owner login, store/user management and audit are tenant-scoped',async()=>{
 const s=await fixture();
 try{
  const status=await s.call('/v1/identity/status','POST',s.proof);assert.equal(status.status,200);assert.equal(status.body.configured,false);
  s.sql.prepare("INSERT INTO cloud_snapshots(access_id,product_id,resource,revision,payload,updated_at) VALUES(?,?, 'default',7,?,?)").run(s.lic.id,'MADACOMMERCE',JSON.stringify({products:[{id:'legacy-p',qty:4}],transactions:[]}),new Date().toISOString());
  const boot=await s.call('/v1/identity/bootstrap','POST',{...s.proof,tenantName:'Boutique QA',username:'owner.qa',displayName:'Owner QA',password:'LongPassphrase!2026',multiUserEnabled:true,multiStoreEnabled:true});
  assert.equal(boot.status,201);assert.equal(boot.body.user.role,'owner');assert.ok(boot.body.sessionToken);
  const migrated=s.sql.prepare("SELECT revision,payload FROM cloud_snapshots WHERE access_id=? AND product_id=? AND resource=?").get(s.lic.id,'MADACOMMERCE','store_'+boot.body.store.storeId);assert.equal(migrated.revision,7);assert.equal(JSON.parse(migrated.payload).products[0].id,'legacy-p');
  const second=await s.call('/v1/identity/bootstrap','POST',{...s.proof,tenantName:'Other tenant',username:'other',displayName:'Other',password:'LongPassphrase!2026'});
  assert.equal(second.status,409);
  const me=await s.call('/v1/identity/me','GET',undefined,boot.body.sessionToken);assert.equal(me.status,200);assert.equal(me.body.tenant.displayName,'Boutique QA');assert.equal(me.body.user.role,'owner');assert.equal(me.body.stores.length,1);
  const store=await s.call('/v1/identity/stores','POST',{name:'Boutique Analakely',code:'ANALAKELY'},boot.body.sessionToken);assert.equal(store.status,201);
  const created=await s.call('/v1/identity/users','POST',{username:'vendeur.01',displayName:'Vendeur QA',password:'AnotherLong!2026',role:'salesperson',storeIds:[boot.body.store.storeId]},boot.body.sessionToken);
  assert.equal(created.status,201);assert.equal(created.body.user.role,'salesperson');
  const login=await s.call('/v1/identity/login','POST',{productId:'MADACOMMERCE',tenantId:boot.body.tenant.tenantId,username:'vendeur.01',password:'AnotherLong!2026'});
  assert.equal(login.status,200);assert.equal(login.body.user.role,'salesperson');assert.equal(login.body.stores.length,1);
  assert.equal((await s.call('/v1/identity/users','GET',undefined,login.body.sessionToken)).status,403);
  assert.equal((await s.call('/v1/identity/stores','POST',{name:'Unauthorized store',code:'UNAUTH'},login.body.sessionToken)).status,403);
  const badLogin={productId:'MADACOMMERCE',tenantId:boot.body.tenant.tenantId,username:'vendeur.01',password:'wrong-password'};
  for(let i=0;i<4;i++)assert.equal((await s.call('/v1/identity/login','POST',badLogin)).status,401);
  assert.equal((await s.call('/v1/identity/login','POST',badLogin)).status,429);
  const audit=await s.call('/v1/identity/audit','GET',undefined,boot.body.sessionToken);assert.equal(audit.status,200);assert.ok(audit.body.items.some(x=>x.action==='user.create'));assert.ok(audit.body.items.some(x=>x.action==='store.create'));
  const overview=await s.call('/v1/identity/overview','GET',undefined,boot.body.sessionToken);assert.equal(overview.status,200);assert.equal(overview.body.totals.storeCount,2);
  assert.equal((await s.call('/v1/identity/logout','POST',{},login.body.sessionToken)).status,200);
  assert.equal((await s.call('/v1/identity/me','GET',undefined,login.body.sessionToken)).status,401);
  assert.equal((await s.call('/v1/identity/status','POST',{...s.proof,licenseToken:'forged'})).status,401);
 }finally{s.close()}
});
test('Identity endpoints reject trial proof, weak passwords and unauthenticated access',async()=>{
 const s=await fixture();
 try{
  const trialDevice='synthetic-trial-device-001';
  const trial=await s.call('/v1/trial','POST',{productId:'MADACOMMERCE',installationId:trialDevice});assert.equal(trial.status,200);
  const trialStatus=await s.call('/v1/identity/status','POST',{productId:'MADACOMMERCE',installationId:trialDevice,licenseToken:trial.body.token});assert.equal(trialStatus.status,403);
  const weak=await s.call('/v1/identity/bootstrap','POST',{...s.proof,tenantName:'QA',username:'owner',displayName:'Owner',password:'123456',multiUserEnabled:true});assert.equal(weak.status,400);
  assert.equal((await s.call('/v1/identity/users','GET')).status,401);
 }finally{s.close()}
});


test('Multi-user Cloud requires an active identity session, store assignment and role-allowed writes',async()=>{
 const s=await fixture();
 try{
  await s.admin('/admin/licenses/'+s.lic.id+'/cloud','PATCH',{enabled:true,maxBytes:1048576,requestsDay:100});
  const boot=await s.call('/v1/identity/bootstrap','POST',{...s.proof,tenantName:'Boutique Cloud QA',username:'owner.cloud',displayName:'Owner Cloud',password:'OwnerLongPass!2026',multiUserEnabled:true,multiStoreEnabled:true});
  assert.equal(boot.status,201);
  const created=await s.call('/v1/identity/users','POST',{username:'seller.cloud',displayName:'Seller Cloud',password:'SellerLongPass!2026',role:'salesperson',storeIds:[boot.body.store.storeId]},boot.body.sessionToken);
  assert.equal(created.status,201);
  const login=await s.call('/v1/identity/login','POST',{productId:'MADACOMMERCE',tenantId:boot.body.tenant.tenantId,username:'seller.cloud',password:'SellerLongPass!2026'});
  assert.equal(login.status,200);
  const missing=await s.call('/v1/cloud/token','POST',{...s.proof});assert.equal(missing.status,401);
  const issue=async(sessionToken)=>s.call('/v1/cloud/token','POST',{...s.proof,identitySessionToken:sessionToken});
  const sellerCloud=await issue(login.body.sessionToken);assert.equal(sellerCloud.status,200);
  const ownerCloud=await issue(boot.body.sessionToken);assert.equal(ownerCloud.status,200);
  const resource='/v1/cloud/snapshot?resource=store_'+boot.body.store.storeId;
  const initial={cashOpening:0,products:[{id:'p1',qty:10,name:'Item QA'}],transactions:[],contacts:[],settings:{}};
  assert.equal((await s.call(resource,'PUT',{expectedRevision:0,snapshot:initial},ownerCloud.body.token)).status,200);
  const allowed={...initial,products:[{...initial.products[0],qty:9}],transactions:[{id:'sale-1',type:'sale',amount:1000}]};
  assert.equal((await s.call(resource,'PUT',{expectedRevision:1,snapshot:allowed},sellerCloud.body.token)).status,200);
  const forbidden={...allowed,settings:{company:'forbidden edit'}};
  assert.equal((await s.call(resource,'PUT',{expectedRevision:2,snapshot:forbidden},sellerCloud.body.token)).status,403);
  assert.equal((await s.call('/v1/cloud/snapshot?resource=default','GET',undefined,sellerCloud.body.token)).status,403);
  const otherStore=await s.call('/v1/identity/stores','POST',{name:'Second shop',code:'SECOND'},boot.body.sessionToken);assert.equal(otherStore.status,201);
  assert.equal((await s.call('/v1/cloud/snapshot?resource=store_'+otherStore.body.store.storeId,'GET',undefined,sellerCloud.body.token)).status,403);
  assert.equal((await s.call('/v1/cloud/snapshot?resource=store_'+otherStore.body.store.storeId,'GET',undefined,ownerCloud.body.token)).status,200);
  await s.call('/v1/identity/logout','POST',{},login.body.sessionToken);
  assert.equal((await s.call(resource,'GET',undefined,sellerCloud.body.token)).status,403);
 }finally{s.close()}
});


test('Multi-store can be enabled without multi-user accounts',async()=>{
 const s=await fixture();
 try{
  await s.admin('/admin/licenses/'+s.lic.id+'/cloud','PATCH',{enabled:true,maxBytes:1048576,requestsDay:100});
  const boot=await s.call('/v1/identity/bootstrap','POST',{...s.proof,tenantName:'Solo Multi Store',username:'owner.solo',displayName:'Owner Solo',password:'SoloLongPass!2026',multiUserEnabled:false,multiStoreEnabled:true});
  assert.equal(boot.status,201);assert.equal(boot.body.tenant.multiUserEnabled,false);assert.equal(boot.body.tenant.multiStoreEnabled,true);
  assert.equal((await s.call('/v1/identity/users','POST',{username:'blocked',displayName:'Blocked',password:'AnotherLong!2026',role:'salesperson',storeIds:[boot.body.store.storeId]},boot.body.sessionToken)).status,409);
  const store=await s.call('/v1/identity/stores','POST',{name:'Deuxième point',code:'SECOND'},boot.body.sessionToken);assert.equal(store.status,201);
  const cloud=await s.call('/v1/cloud/token','POST',{...s.proof,identitySessionToken:boot.body.sessionToken});assert.equal(cloud.status,200);
  assert.equal((await s.call('/v1/cloud/snapshot?resource=default','GET',undefined,cloud.body.token)).status,403);
  assert.equal((await s.call('/v1/cloud/snapshot?resource=store_'+store.body.store.storeId,'GET',undefined,cloud.body.token)).status,200);
 }finally{s.close()}
});


test('Revoked or expired paid license invalidates identity sessions',async()=>{
 const s=await fixture();
 try{
  const boot=await s.call('/v1/identity/bootstrap','POST',{...s.proof,tenantName:'Revocation QA',username:'owner.rev',displayName:'Owner Rev',password:'RevocationLong!2026',multiUserEnabled:true,multiStoreEnabled:false});
  assert.equal(boot.status,201);
  s.sql.prepare("UPDATE licenses SET status='revoked' WHERE id=?").run(s.lic.id);
  assert.equal((await s.call('/v1/identity/me','GET',undefined,boot.body.sessionToken)).status,401);
  assert.equal((await s.call('/v1/identity/status','POST',s.proof)).status,403);
  assert.equal((await s.call('/v1/identity/login','POST',{productId:'MADACOMMERCE',tenantId:boot.body.tenant.tenantId,username:'owner.rev',password:'RevocationLong!2026'})).status,401);
 }finally{s.close()}
});


test('Cashier, stock manager and manager writes follow their role boundaries',async()=>{
 const s=await fixture();
 try{
  await s.admin('/admin/licenses/'+s.lic.id+'/cloud','PATCH',{enabled:true,maxBytes:1048576,requestsDay:100});
  const boot=await s.call('/v1/identity/bootstrap','POST',{...s.proof,tenantName:'Role Matrix QA',username:'owner.roles',displayName:'Owner Roles',password:'RoleMatrixLong!2026',multiUserEnabled:true,multiStoreEnabled:false});
  const storeId=boot.body.store.storeId;
  const create=async(username,role)=>s.call('/v1/identity/users','POST',{username,displayName:username,password:'RoleMatrixLong!2026',role,storeIds:[storeId]},boot.body.sessionToken);
  const cashier=await create('cashier.qa','cashier'),stock=await create('stock.qa','stock_manager'),manager=await create('manager.qa','manager');
  assert.equal(cashier.status,201);assert.equal(stock.status,201);assert.equal(manager.status,201);
  const login=async(username)=>s.call('/v1/identity/login','POST',{productId:'MADACOMMERCE',tenantId:boot.body.tenant.tenantId,username,password:'RoleMatrixLong!2026'});
  const cashLogin=await login('cashier.qa'),stockLogin=await login('stock.qa'),managerLogin=await login('manager.qa');
  const token=async(sessionToken)=>(await s.call('/v1/cloud/token','POST',{...s.proof,identitySessionToken:sessionToken})).body.token;
  const cashToken=await token(cashLogin.body.sessionToken),stockToken=await token(stockLogin.body.sessionToken),managerToken=await token(managerLogin.body.sessionToken);
  const resource='/v1/cloud/snapshot?resource=store_'+storeId;
  const base={cashOpening:0,products:[{id:'p1',qty:10,name:'Item'}],transactions:[],contacts:[],settings:{}};
  assert.equal((await s.call(resource,'PUT',{expectedRevision:0,snapshot:base},(await token(boot.body.sessionToken)))).status,200);
  const cashSnapshot={...base,transactions:[{id:'cash-1',type:'cashin',amount:500}]};
  assert.equal((await s.call(resource,'PUT',{expectedRevision:1,snapshot:cashSnapshot},cashToken)).status,200);
  const stockSnapshot={...cashSnapshot,products:[{...base.products[0],qty:15}],transactions:[...cashSnapshot.transactions,{id:'purchase-1',type:'purchase',amount:1000}]};
  assert.equal((await s.call(resource,'PUT',{expectedRevision:2,snapshot:stockSnapshot},stockToken)).status,200);
  const managerSnapshot={...stockSnapshot,settings:{company:'Manager edit'}};
  assert.equal((await s.call(resource,'PUT',{expectedRevision:3,snapshot:managerSnapshot},managerToken)).status,200);
 }finally{s.close()}
});
