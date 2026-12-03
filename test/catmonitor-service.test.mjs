import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, StateError } from '../lib/catmonitor-store.mjs';
import { createCatmonitorService } from '../lib/catmonitor-service.mjs';
import { createHandler } from '../api/catmonitor.mjs';

const now=Date.parse('2026-10-01T12:00:00Z'),clone=v=>JSON.parse(JSON.stringify(v));
function memoryStore(){let state=emptyState(now);return {configured:true,durable:true,read:async()=>({state:clone(state),etag:String(state.revision)}),write:async(value,etag)=>{if(etag!==String(state.revision))throw new StateError('REVISION_CONFLICT','Conflict',409);state={...clone(value),revision:value.revision+1};return{state:clone(state),etag:String(state.revision)};}};}
function service(options={}){return createCatmonitorService({store:memoryStore(),now:()=>now,env:{},...options});}
const cat={id:'example-cat',name:'Example',health:{urinaryHistory:true}};
test('private application sign-in does not misreport the old connector email monitor as connected',async()=>{const s=service({env:{CATMONITOR_EXTERNAL_MONITOR_ENABLED:'true',CATMONITOR_AUTH_ORIGIN:'https://cats.example.test'}});const out=await s.read();assert.equal(out.delivery.configured,false);assert.equal(out.delivery.status,'private_connection_required');assert.equal(out.delivery.cadenceMinutes,null);assert.match(out.delivery.note,/separately authenticated/);});
test('profile saves return derived needs-data without inventing a calorie prescription',async()=>{const s=service();const out=await s.mutate({operation:'save_profile',revision:0,profile:cat});assert.equal(out.profiles[0].name,'Example');assert.equal(out.revision,1);assert.equal(out.dietPlans[cat.id].ready,false);assert.equal(out.dietPlans[cat.id].calories.dailyKcal,null);assert.equal(out.storage.durable,true);});
test('stale owner writes cannot overwrite a newer saved profile',async()=>{const s=service();await s.mutate({operation:'save_profile',revision:0,profile:cat});await assert.rejects(()=>s.mutate({operation:'save_profile',revision:0,profile:{...cat,name:'Stale'}}),e=>e.code==='REVISION_CONFLICT');assert.equal((await s.read()).profiles[0].name,'Example');});
test('uncertain save retries with the same request ID are idempotent',async()=>{const s=service();const request={operation:'save_profile',revision:0,requestId:'request_0001',profile:cat};await s.mutate(request);const retry=await s.mutate(request);assert.equal(retry.revision,1);assert.equal(retry.profiles.length,1);await assert.rejects(()=>s.mutate({...request,profile:{...cat,name:'Different'}}),e=>e.code==='REQUEST_ID_REUSED');});
test('stable weight IDs deduplicate after a lost response',async()=>{const s=service();await s.mutate({operation:'save_profile',revision:0,profile:cat});const request={operation:'log_weight',revision:1,measurement:{id:'weight_001',catId:cat.id,weightKg:6,measuredAt:'2026-10-01T11:00:00Z',source:'manual'}};await s.mutate(request);const retry=await s.mutate(request);assert.equal(retry.measurements.length,1);assert.equal(retry.revision,2);await assert.rejects(()=>s.mutate({...request,measurement:{...request.measurement,weightKg:8}}),e=>e.code==='RECORD_ID_REUSED');});
test('a telemetry refresh conflict merges observations without losing an owner save',async()=>{const store=memoryStore();const writer=service({store});const reader=service({store,collect:async()=>{await writer.mutate({operation:'save_profile',revision:0,profile:cat});return{version:1,collectedAt:new Date(now).toISOString(),devices:[],events:[],observations:[],feedingPlans:[],cats:[],coverage:[],errors:[]};}});const result=await reader.read({refresh:true});assert.equal(result.profiles[0].id,cat.id);assert.equal(result.revision,2);assert.equal(result.telemetry.collectedAt,new Date(now).toISOString());});
test('one vendor cat cannot silently identify two saved cats',async()=>{const s=service();const ref='a'.repeat(24);await s.mutate({operation:'save_profile',revision:0,profile:{...cat,vendorCatRef:ref}});await assert.rejects(()=>s.mutate({operation:'save_profile',revision:1,profile:{...cat,id:'other',vendorCatRef:ref}}),e=>e.code==='CAT_ALREADY_MAPPED');});
test('profile binding changes reconcile imported history before returning a diet result',async()=>{
  const store=memoryStore(),first=await store.read(),oldRef='a'.repeat(24),newRef='b'.repeat(24);
  const linked={...cat,vendorCatRef:oldRef,deviceWeightUnit:'kg',syncLitterWeights:true};
  const manual={id:'manual',catId:cat.id,weightKg:6,measuredAt:'2026-10-01T10:00:00Z',source:'manual'};
  const oldImport={id:'scale_old',catId:cat.id,weightKg:6.1,measuredAt:'2026-10-01T11:00:00Z',source:'litterbox',confirmed:true,sourceEventId:'old',sourceCatRef:oldRef,sourceWeightUnit:'kg',normalizedWeightUnit:'kg'};
  const event={id:'new',type:'litter_visit',catRef:newRef,at:'2026-10-01T11:30:00Z',values:{assigned:true,weight:{value:6.2}}};
  await store.write({...first.state,profiles:[linked],measurements:[manual,oldImport],telemetry:{...first.state.telemetry,events:[event]}},first.etag);
  const out=await service({store}).mutate({operation:'save_profile',revision:1,profile:{...linked,vendorCatRef:newRef}});
  assert.equal(out.measurements.length,2);assert.ok(out.measurements.some(row=>row.id===manual.id));
  assert.ok(!out.measurements.some(row=>row.sourceEventId==='old'));
  assert.equal(out.measurements.find(row=>row.source==='litterbox').sourceCatRef,newRef);
  assert.equal(out.weightSync.removedStaleImports,1);assert.equal(out.weightSync.imported,1);
});
test('ordinary reads exclude unverifiable legacy device weights without dropping an owner weight',async()=>{
  const store=memoryStore(),first=await store.read();
  const manual={id:'manual',catId:cat.id,weightKg:6,measuredAt:'2026-10-01T10:00:00Z',source:'manual'};
  const legacy={id:'old-import',catId:cat.id,weightKg:6.8,measuredAt:'2026-10-01T11:00:00Z',source:'litterbox',confirmed:true,sourceEventId:'old'};
  await store.write({...first.state,profiles:[cat],measurements:[manual,legacy]},first.etag);
  const result=await service({store}).read();
  assert.deepEqual(result.measurements,[manual]);assert.equal(result.dietPlans[cat.id].currentWeightKg,6);
  assert.equal((await store.read()).state.measurements.length,2);
});
test('saving a deliberate weigh-in preserves older owner rows even with a full imported history',async()=>{
  const store=memoryStore(),first=await store.read(),ref='a'.repeat(24);
  const linked={...cat,vendorCatRef:ref,deviceWeightUnit:'kg',syncLitterWeights:true};
  const manual={id:'baseline',catId:cat.id,weightKg:6,measuredAt:'2026-09-30T10:00:00Z',source:'manual'};
  const imported=Array.from({length:3999},(_,i)=>({id:`scale_${i}`,catId:cat.id,weightKg:6,measuredAt:new Date(now-i*1000).toISOString(),source:'litterbox',confirmed:true,sourceEventId:`event${i}`,sourceCatRef:ref,sourceWeightUnit:'kg',normalizedWeightUnit:'kg'}));
  await store.write({...first.state,profiles:[linked],measurements:[manual,...imported]},first.etag);
  const out=await service({store}).mutate({operation:'log_weight',revision:1,measurement:{id:'new-owner',catId:cat.id,weightKg:6.1,measuredAt:new Date(now).toISOString(),source:'manual'}});
  assert.equal(out.measurements.length,4000);assert.ok(out.measurements.some(row=>row.id==='baseline'));assert.ok(out.measurements.some(row=>row.id==='new-owner'));
});
function response(){return{headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.statusCode=n;return this;},json(v){this.body=v;return this;}};}
test('state API rejects cross-origin writes before calling the mutation service',async()=>{let mutations=0;const h=createHandler({service:{mutate:async()=>{mutations++;}}});const res=response();await h({method:'POST',url:'/api/catmonitor',headers:{host:'example.test',origin:'https://other.test','content-type':'application/json','x-catmonitor-action':'1'},body:{}},res);assert.equal(res.statusCode,403);assert.equal(mutations,0);});
test('the alert feed exposes only notification information and never calls a device action',async()=>{let readOptions;const h=createHandler({service:{read:async options=>{readOptions=options;return{revision:3,alerts:[],settings:{notifications:{emailEnabled:false}},delivery:{configured:true},telemetry:{coverage:[],errors:[]},profiles:[{name:'Private profile'}],checkedAt:'now'};}}});const res=response();await h({method:'GET',url:'/api/catmonitor?view=alerts&refresh=1',headers:{}},res);assert.equal(res.statusCode,200);assert.equal(readOptions.refresh,true);assert.equal(res.body.profiles,undefined);assert.equal(res.body.preferences.emailEnabled,false);assert.match(res.headers['Cache-Control'],/no-store/);});
