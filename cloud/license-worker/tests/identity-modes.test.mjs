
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
