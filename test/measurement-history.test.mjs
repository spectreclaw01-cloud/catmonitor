import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, StateError } from '../lib/catmonitor-store.mjs';
import { createCatmonitorService } from '../lib/catmonitor-service.mjs';
import { activeMeasurementRecords, buildBodyTrends, MEASUREMENT_HISTORY_LIMIT, withLegacyBodyBaselines } from '../lib/measurement-history.mjs';
import { validateBodyMeasurement, validateProfile, validateWeight } from '../lib/catmonitor-validation.mjs';

const now=Date.parse('2026-10-01T12:00:00Z'), clone=value=>JSON.parse(JSON.stringify(value));
const cat={id:'history-example',name:'Example',body:{chestCm:40,abdomenCm:46,bodyLengthCm:43,hindlimbCm:17},bcs:7};
function memoryStore(initial={}) {
  let state={...emptyState(now),...clone(initial)};
  return {configured:true,read:async()=>({state:clone(state),etag:String(state.revision)}),write:async(value,etag)=>{
    if(etag!==String(state.revision))throw new StateError('REVISION_CONFLICT','Conflict',409);
    state={...clone(value),revision:state.revision+1};return{state:clone(state),etag:String(state.revision)};
  }};
}
function service(initial={},options={}) {
  const store=memoryStore(initial), api=createCatmonitorService({store,now:()=>now,env:{},...options});
  return {store,api};
}
const body=(id,measuredAt,values={})=>({id,catId:cat.id,measuredAt,...values});
const weight=(id,weightKg,measuredAt='2026-09-20T12:00:00Z')=>({id,catId:cat.id,measuredAt,weightKg,source:'manual'});

test('legacy profiles expose a deterministic undated baseline without a write or guessed measurement date',async()=>{
  const {api,store}=service({profiles:[cat]});
  const first=await api.read(),second=await api.read();
  assert.equal(first.revision,0);assert.equal(first.bodyMeasurements.length,1);
  assert.equal(first.bodyMeasurements[0].id,second.bodyMeasurements[0].id);
  assert.equal(first.bodyMeasurements[0].measuredAt,null);assert.equal(first.bodyMeasurements[0].recordedAt,null);
  assert.equal(first.bodyMeasurements[0].legacy,true);assert.equal(first.bodyMeasurements[0].abdomenCm,46);
  assert.equal(first.bodyTrends[cat.id].fields.abdomenCm.value,46);
  assert.equal(first.bodyTrends[cat.id].fields.abdomenCm.delta,null);
  assert.equal((await store.read()).state.bodyMeasurements.length,0);
});

test('body logging retains the undated baseline and derives honest per-field changes',async()=>{
  const {api}=service({profiles:[cat]});
  const out=await api.mutate({operation:'log_body_measurement',revision:0,requestId:'measure_001',bodyMeasurement:body('body-one','2026-09-20',{chestCm:39,abdomenCm:44,bcs:6})});
  assert.equal(out.bodyMeasurements.length,2);
  assert.equal(out.profiles[0].body.abdomenCm,44);assert.equal(out.profiles[0].body.bodyLengthCm,43);
  assert.equal(out.profiles[0].bcs,6);
  const trend=out.bodyTrends[cat.id];
  assert.equal(trend.fields.abdomenCm.delta,-2);assert.equal(trend.fields.abdomenCm.direction,'smaller');
  assert.equal(trend.fields.bcs.direction,'lower');assert.equal(trend.fields.abdomenCm.spanDays,null);
  assert.equal(trend.fields.abdomenCm.baselineMeasuredAt,null);
  assert.ok(Math.abs(trend.fields.abdomenCm.deltaPercent-(-2/46*100))<1e-5);
  assert.equal(trend.count,2);assert.equal(trend.datedCount,1);assert.equal(trend.changes.length,1);
});

test('profile dimension edits retain prior values while food and health edits do not create measurements',async()=>{
  const {api}=service({profiles:[cat]});
  const healthOnly=await api.mutate({operation:'save_profile',revision:0,profile:{...cat,food:{dryKcalPerGram:4},health:{urinaryHistory:true}}});
  assert.equal(healthOnly.bodyMeasurements.length,1);assert.equal(healthOnly.bodyMeasurements[0].measuredAt,null);
  const changed=await api.mutate({operation:'save_profile',revision:1,profile:{...healthOnly.profiles[0],body:{...healthOnly.profiles[0].body,abdomenCm:44}}});
  assert.equal(changed.bodyMeasurements.length,2);assert.equal(changed.bodyMeasurements[0].abdomenCm,46);
  assert.equal(changed.bodyMeasurements[1].measuredAt,null);assert.equal(changed.bodyMeasurements[1].recordedAt,new Date(now).toISOString());
  assert.equal(changed.bodyTrends[cat.id].fields.abdomenCm.delta,-2);
  const again=await api.mutate({operation:'save_profile',revision:2,profile:{...changed.profiles[0],food:{dryKcalPerGram:4.1}}});
  assert.equal(again.bodyMeasurements.length,2);assert.equal(again.bodyMeasurements[0].measuredAt,null);
});

test('a profile BCS edit creates a recorded observation without claiming a fresh tape measurement date',async()=>{
  const {api}=service({profiles:[cat]});
  const out=await api.mutate({operation:'save_profile',revision:0,profile:{...cat,bcs:6}});
  assert.equal(out.bodyMeasurements.length,2);assert.equal(out.bodyMeasurements[1].bcs,6);
  assert.equal(out.bodyMeasurements[1].measuredAt,null);assert.equal(out.profiles[0].bcs,6);
});

test('editing profile body notes preserves the edit and the old baseline note without creating a measurement',async()=>{
  const original={...cat,body:{...cat.body,notes:'Original profile note'}}, {api}=service({profiles:[original]});
  const out=await api.mutate({operation:'save_profile',revision:0,profile:{...original,body:{...original.body,notes:'Updated profile note'}}});
  assert.equal(out.profiles[0].body.notes,'Updated profile note');assert.equal(out.bodyMeasurements.length,1);
  assert.equal(out.bodyMeasurements[0].notes,'Original profile note');assert.equal(out.bodyMeasurements[0].measuredAt,null);
  const next=await api.mutate({operation:'log_body_measurement',revision:1,bodyMeasurement:body('new-note','2026-09-25',{abdomenCm:43,notes:'Note about this observation'})});
  assert.equal(next.profiles[0].body.notes,'Updated profile note');
  assert.equal(next.bodyMeasurements.find(row=>row.id==='new-note').notes,'Note about this observation');
});

test('backdated partial measurements preserve newer current fields and use field-specific previous dates',async()=>{
  const {api}=service({profiles:[cat]});
  await api.mutate({operation:'log_body_measurement',revision:0,bodyMeasurement:body('latest','2026-09-25',{abdomenCm:43})});
  const out=await api.mutate({operation:'log_body_measurement',revision:1,bodyMeasurement:body('earlier','2026-09-10',{abdomenCm:45,chestCm:39})});
  assert.equal(out.profiles[0].body.abdomenCm,43);assert.equal(out.profiles[0].body.chestCm,39);
  assert.equal(out.bodyTrends[cat.id].fields.abdomenCm.previousValue,45);
  assert.equal(out.bodyTrends[cat.id].fields.abdomenCm.spanDays,15);
  assert.equal(out.bodyTrends[cat.id].fields.chestCm.spanDays,null);
});

test('body corrections append an audit chain, never activate replaced values, and preserve retry identity',async()=>{
  const {api}=service({profiles:[cat]});
  await api.mutate({operation:'log_body_measurement',revision:0,bodyMeasurement:body('mistake','2026-09-20',{abdomenCm:80})});
  const request={operation:'log_body_measurement',revision:1,bodyMeasurement:body('corrected','2026-09-20',{abdomenCm:44,supersedesId:'mistake'})};
  const corrected=await api.mutate(request),retry=await api.mutate(request);
  assert.equal(retry.revision,2);assert.equal(corrected.bodyMeasurements.length,3);
  assert.equal(corrected.bodyMeasurements.find(row=>row.id==='mistake').isCurrent,false);
  assert.equal(corrected.bodyMeasurements.find(row=>row.id==='mistake').supersededBy,'corrected');
  assert.equal(corrected.bodyTrends[cat.id].fields.abdomenCm.previousValue,46);
  assert.equal(corrected.profiles[0].body.abdomenCm,44);
  await assert.rejects(()=>api.mutate({...request,revision:2,bodyMeasurement:body('again','2026-09-20',{abdomenCm:43,supersedesId:'mistake'})}),error=>error.code==='MEASUREMENT_ALREADY_CORRECTED');
  const next=await api.mutate({operation:'log_body_measurement',revision:2,bodyMeasurement:body('corrected-again','2026-09-20',{abdomenCm:43,supersedesId:'corrected'})});
  assert.equal(next.bodyTrends[cat.id].fields.abdomenCm.previousValue,46);
  assert.equal(next.bodyTrends[cat.id].count,2);assert.equal(next.bodyTrends[cat.id].correctionCount,2);
  const oldRetry=await api.mutate(request);assert.equal(oldRetry.profiles[0].body.abdomenCm,43);assert.equal(oldRetry.revision,3);
});

test('correction targets must be existing current records for the same cat',async()=>{
  const other={...cat,id:'other-example'}, {api}=service({profiles:[cat,other]});
  await api.mutate({operation:'log_body_measurement',revision:0,bodyMeasurement:body('original','2026-09-20',{abdomenCm:44})});
  for(const payload of [body('self','2026-09-20',{abdomenCm:44,supersedesId:'self'}),{...body('other-correction','2026-09-20',{abdomenCm:44,supersedesId:'original'}),catId:other.id},body('missing-correction','2026-09-20',{abdomenCm:44,supersedesId:'missing'})]) {
    await assert.rejects(()=>api.mutate({operation:'log_body_measurement',revision:1,bodyMeasurement:payload}),error=>error.code==='INVALID_CORRECTION');
  }
});

test('corrected manual weights are excluded from current diet, weight trends, and import baselines',async()=>{
  const ref='a'.repeat(24), linked={...cat,vendorCatRef:ref,deviceWeightUnit:'kg',syncLitterWeights:true};
  const old=weight('wrong-baseline',10),event={id:'machine-event',type:'litter_visit',catRef:ref,at:'2026-09-21T12:00:00Z',values:{assigned:true,weight:{value:10}}};
  const {api}=service({profiles:[linked],measurements:[old],telemetry:{...emptyState(now).telemetry,events:[event]}});
  const request={operation:'log_weight',revision:0,measurement:{...weight('correct-baseline',6),supersedesId:old.id}};
  const out=await api.mutate(request);
  assert.deepEqual(out.measurements.map(row=>row.id),['correct-baseline']);
  assert.equal(out.dietPlans[cat.id].currentWeightKg,6);assert.equal(out.bodyTrends[cat.id].weight.value,6);
  assert.equal(out.bodyTrends[cat.id].weight.previousValue,null);
  assert.equal(out.weightHistory.find(row=>row.id===old.id).isCurrent,false);
  assert.equal(out.weightSync.imported,0);assert.equal(out.weightSync.outOfRange,1);
  const retry=await api.mutate(request);assert.equal(retry.revision,1);
});

test('a corrected owner baseline invalidates preexisting machine imports admitted under its wrong value',async()=>{
  const ref='d'.repeat(24),linked={...cat,vendorCatRef:ref,deviceWeightUnit:'kg',syncLitterWeights:true};
  const original=weight('wrong-owner',10),imported={id:'scale_existing',catId:cat.id,measuredAt:'2026-09-21T12:00:00Z',weightKg:10,source:'litterbox',confirmed:true,sourceEventId:'existing',sourceCatRef:ref,sourceWeightUnit:'kg',normalizedWeightUnit:'kg'};
  const telemetry={...emptyState(now).telemetry,events:[{id:'existing',type:'litter_visit',catRef:ref,at:imported.measuredAt,values:{assigned:true,weight:{value:10}}}]};
  const {api,store}=service({profiles:[linked],measurements:[original,imported],telemetry},{collect:async()=>telemetry});
  const out=await api.mutate({operation:'log_weight',revision:0,measurement:{...weight('correct-owner',6),supersedesId:original.id}});
  assert.deepEqual(out.measurements.map(row=>row.id),['correct-owner']);assert.equal(out.dietPlans[cat.id].currentWeightKg,6);
  const audit=out.weightHistory.find(row=>row.id===imported.id);assert.equal(audit.isCurrent,false);assert.equal(audit.excludedReason,'corrected_baseline_conflict');
  assert.equal(out.weightSync.excludedByCorrectedBaseline,1);
  assert.ok((await store.read()).state.measurements.some(row=>row.id===imported.id));
  const refreshed=await api.read({refresh:true});
  assert.deepEqual(refreshed.measurements.map(row=>row.id),['correct-owner']);assert.equal(refreshed.weightSync.imported,0);
  assert.equal((await api.read()).bodyTrends[cat.id].weight.value,6);
});

test('a corrected machine event survives as audit and cannot re-import after refresh or mapping changes',async()=>{
  const ref='b'.repeat(24),linked={...cat,vendorCatRef:ref,deviceWeightUnit:'kg',syncLitterWeights:true};
  const baseline=weight('manual-baseline',6);
  const imported={id:'scale_event-original',catId:cat.id,measuredAt:'2026-09-21T12:00:00Z',weightKg:6.2,source:'litterbox',confirmed:true,sourceEventId:'event-original',sourceCatRef:ref,sourceWeightUnit:'kg',normalizedWeightUnit:'kg'};
  const telemetry={...emptyState(now).telemetry,events:[{id:'event-original',type:'litter_visit',catRef:ref,at:imported.measuredAt,values:{assigned:true,weight:{value:6.2}}}]};
  const {api,store}=service({profiles:[linked],measurements:[baseline,imported],telemetry},{collect:async()=>telemetry});
  const corrected=await api.mutate({operation:'log_weight',revision:0,measurement:{...weight('owner-correction',6.05,imported.measuredAt),supersedesId:imported.id}});
  assert.equal(corrected.weightHistory.find(row=>row.id===imported.id).supersededBy,'owner-correction');
  const refreshed=await api.read({refresh:true});
  assert.ok(!refreshed.measurements.some(row=>row.id===imported.id));assert.equal(refreshed.weightSync.imported,0);
  assert.ok((await store.read()).state.weightHistory.some(row=>row.id===imported.id));
  const remapped=await api.mutate({operation:'save_profile',revision:refreshed.revision,profile:{...refreshed.profiles[0],vendorCatRef:'c'.repeat(24)}});
  assert.equal(remapped.weightHistory.find(row=>row.id===imported.id).isCurrent,false);
  assert.ok(remapped.measurements.some(row=>row.id==='owner-correction'));
});

test('body history capacity rejects a new save without discarding baselines or corrections',async()=>{
  const records=Array.from({length:MEASUREMENT_HISTORY_LIMIT},(_,index)=>({...body(`body-${index}`,'2026-09-20T12:00:00.000Z',{abdomenCm:44}),recordedAt:null,source:'manual'}));
  const {api,store}=service({profiles:[cat],bodyMeasurements:records});
  await assert.rejects(()=>api.mutate({operation:'log_body_measurement',revision:0,bodyMeasurement:body('too-many','2026-09-25',{abdomenCm:43})}),error=>error.code==='MEASUREMENT_HISTORY_FULL');
  assert.deepEqual((await store.read()).state.bodyMeasurements,records);
});

test('deliberate weight capacity rejects new rows without deleting owner history',async()=>{
  const records=Array.from({length:MEASUREMENT_HISTORY_LIMIT},(_,index)=>weight(`weight-${index}`,6));
  const {api,store}=service({profiles:[cat],measurements:records});
  await assert.rejects(()=>api.mutate({operation:'log_weight',revision:0,measurement:weight('too-many',6)}),error=>error.code==='MEASUREMENT_HISTORY_FULL');
  assert.equal((await store.read()).state.measurements.length,MEASUREMENT_HISTORY_LIMIT);
});

test('measurement validation rejects invalid dates, empty readings, fractional BCS and unknown fields',()=>{
  for(const value of [body('invalid','2026-02-30',{abdomenCm:44}),body('invalid','2026-12-10',{abdomenCm:44}),body('invalid','2026-09-20',{}),body('invalid','2026-09-20',{bcs:5.5}),body('invalid','2026-09-20',{weightKg:6})])assert.throws(()=>validateBodyMeasurement(value,[cat],now),error=>error.code==='INVALID_INPUT');
  assert.equal(validateBodyMeasurement(body('valid','2026-09-20',{bcs:6,abdomenCm:null}),[cat],now).bcs,6);
  assert.equal(validateWeight({...weight('valid',6),supersedesId:'scale_'+'a'.repeat(100)},[cat],now).supersedesId.length,106);
});

test('diet and meal preferences validate explicit modes and distinct crossing-midnight windows',()=>{
  const profile={...cat,diet:{mode:'gentle'},meals:{count:4,timingMode:'window',windowStart:'20:00',windowEnd:'08:00',distribution:'later'}};
  const out=validateProfile(profile,now);assert.equal(out.diet.mode,'gentle');assert.equal(out.meals.windowEnd,'08:00');
  assert.throws(()=>validateProfile({...profile,diet:{mode:'aggressive'}},now));
  assert.throws(()=>validateProfile({...profile,meals:{...profile.meals,windowEnd:'20:00'}},now));
  assert.throws(()=>validateProfile({...profile,meals:{...profile.meals,windowStart:'25:00'}},now));
  assert.throws(()=>validateProfile({...profile,meals:{timingMode:'custom',times:[]}},now));
  for(const times of [null,false,0,''])assert.throws(()=>validateProfile({...profile,meals:{times}},now));
  for(const supersedesId of [null,false,0,''])assert.throws(()=>validateWeight({...weight('valid',6),supersedesId},[cat],now));
});

test('correction exclusion is cat-specific and field deltas do not invent a clinical meaning',()=>{
  const values=[{...body('one',null,{abdomenCm:44}),legacy:true},body('two','2026-09-20',{abdomenCm:45}),body('fix','2026-09-20',{abdomenCm:43,supersedesId:'two'})];
  assert.equal(activeMeasurementRecords(values).length,2);
  const trends=buildBodyTrends({profiles:[cat],bodyMeasurements:values});
  assert.equal(trends[cat.id].fields.abdomenCm.direction,'smaller');
  assert.equal(trends[cat.id].fields.abdomenCm.delta,-1);assert.equal(trends[cat.id].fields.abdomenCm.spanDays,null);
  assert.equal(withLegacyBodyBaselines([cat],values).length,3);
});
