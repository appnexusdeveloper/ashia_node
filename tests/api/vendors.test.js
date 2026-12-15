'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
if(process.env.DB_DIALECT!=='sqlite')throw new Error('Run against an isolated SQLite database.');
const app=require('../../src/app');const models=require('../../src/models');const db=models.sequelize;
let server,base,csrf;const jar={};const cookies=()=>Object.entries(jar).map(([k,v])=>`${k}=${v}`).join(';');
async function raw(path,opts={}){const r=await fetch(base+path,{redirect:'manual',...opts,headers:{cookie:cookies(),...(opts.headers||{})}});for(const c of r.headers.getSetCookie()){const [kv]=c.split(';'),i=kv.indexOf('=');jar[kv.slice(0,i)]=kv.slice(i+1)}return r}
const token=html=>(/name="_token" value="([^"]+)"/.exec(html)||[])[1];
async function form(path,data){return raw(path,{method:'POST',body:new URLSearchParams(data),headers:{'content-type':'application/x-www-form-urlencoded'}})}
async function api(method,path,data){const r=await raw('/admin/api/vendors'+path,{method,body:data instanceof FormData?data:data?JSON.stringify(data):undefined,headers:{accept:'application/json',...(data instanceof FormData?{}:{'content-type':'application/json'}),'x-csrf-token':csrf}});let j={};try{j=await r.json()}catch{}return{s:r.status,d:j.data,j}}
test.before(async()=>{await db.authenticate();await require('../../src/middleware/session').init();server=app.listen(0);await new Promise(r=>server.once('listening',r));base=`http://127.0.0.1:${server.address().port}`;const login=await(await raw('/login')).text();await form('/login',{_token:token(login),email:'admin@ashialogistics.com',password:'Admin@12345'});const two=await(await raw('/2fa')).text();const code=/letter-spacing:3px[^>]*>(\d{6})</.exec(two);if(code)await form('/2fa',{_token:token(two),code:code[1]});const page=await(await raw('/admin/vendors/vendor-directory')).text();csrf=/data-token="([^"]+)"/.exec(page)?.[1];});
test.after(()=>server?.close());
test('vendor onboarding, verification, contract/SLA, service request, review and history are linked to one vendor',async()=>{
  assert.ok(csrf);for(const p of ['/admin/vendors/vendor-directory','/admin/vendors/agent-contracts'])assert.equal((await raw(p)).status,200);
  const category='Custom vendor category '+Date.now();assert.equal((await api('POST','/categories',{name:category})).s,201);const reference=(await api('GET','/reference')).d;assert.ok(reference.categories.includes(category));assert.ok(reference.countries.some(x=>x.name==='Cameroon'));
  const locations=await api('GET','/locations?country=Cameroon&state=Littoral');assert.equal(locations.s,200);assert.ok(locations.d.states.includes('Centre'));assert.ok(locations.d.cities.includes('Douala'));assert.ok(!locations.d.cities.includes('Yaoundé'));
  const angola=await api('GET','/locations?country=Angola&state=Luanda');assert.equal(angola.s,200);assert.ok(angola.d.states.includes('Benguela'));assert.ok(angola.d.cities.includes('Luanda'));
  const bahrain=await api('GET','/locations?country=Bahrain');assert.equal(bahrain.s,200);assert.ok(bahrain.d.states.includes('Capital Governorate'));assert.deepEqual(bahrain.d.cities,[]);
  const capital=await api('GET','/locations?country=Bahrain&state=Capital%20Governorate');assert.equal(capital.s,200);assert.ok(capital.d.cities.includes('Manama'));assert.ok(!capital.d.cities.includes('Riffa'));
  const suffix=Date.now();let r=await api('POST','',{name:'Test maintenance vendor '+suffix,category:'Vehicle Maintenance Provider',vendor_type:'Service Provider',registration_no:'TEST-'+suffix,country:'Cameroon',city:'Douala',contact:'Test Contact'});assert.equal(r.s,201,JSON.stringify(r.j));const v=r.d;assert.match(v.code,/^VND-/);assert.equal(v.status,'Draft');
  const fd=new FormData();fd.set('title','Registration Certificate');fd.set('document_type','Company Registration Certificate');fd.set('file',new Blob(['test file'],{type:'application/pdf'}),'registration.pdf');assert.equal((await api('POST',`/${v.id}/documents`,fd)).s,201);
  const docs=await db.query('SELECT id FROM vendor_documents WHERE vendor_id=:v',{replacements:{v:v.id},type:'SELECT'});assert.equal((await api('PUT',`/documents/${docs[0].id}/verify`,{status:'Verified'})).s,200);
  assert.equal((await api('POST',`/${v.id}/status`,{status:'Pending Verification'})).s,200);assert.equal((await api('POST',`/${v.id}/status`,{status:'Under Review'})).s,200);assert.equal((await api('POST',`/${v.id}/status`,{status:'Approved'})).s,200);assert.equal((await api('POST',`/${v.id}/status`,{status:'Active'})).s,200);
  const dates={starts_on:'2026-01-01',ends_on:'2027-12-31'};r=await api('POST',`/${v.id}/contracts`,{title:'Fleet service agreement',contract_type:'Maintenance Agreement',...dates,currency:'XAF'});assert.equal(r.s,201,JSON.stringify(r.j));const c=r.d;
  assert.equal((await api('POST',`/contracts/${c.id}/submit`,{})).s,200);assert.equal((await api('POST',`/contracts/${c.id}/approve`,{})).s,200);
  assert.equal((await api('POST',`/contracts/${c.id}/slas`,{service_category:'Vehicle repair',response_minutes:60,resolution_minutes:1440})).s,201);
  r=await api('POST',`/${v.id}/reviews`,{period_start:'2026-01-01',period_end:'2026-06-30',quality_score:90,delivery_score:80,sla_score:85,response_score:90,issue_resolution_score:80,cost_score:75});assert.equal(r.s,201,JSON.stringify(r.j));assert.equal(r.d[0].overall_score,83.33);
  r=await api('POST',`/${v.id}/service-requests`,{category:'Vehicle repair',description:'Scheduled maintenance'});assert.equal(r.s,201,JSON.stringify(r.j));const request=r.d;assert.equal((await api('PUT',`/service-requests/${request.id}/status`,{status:'Accepted'})).s,200);
  const h=await api('GET',`/${v.id}/history`);assert.equal(h.s,200);assert.ok(h.d.status.length>=4);const list=await api('GET','?search='+encodeURIComponent(v.code));assert.equal(list.d.total,1);
  assert.equal((await api('GET','/999999')).s,404);assert.equal((await api('POST','/not-a-number',{})).s,404);
});
