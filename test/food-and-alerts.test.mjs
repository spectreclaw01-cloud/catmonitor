import test from 'node:test';
import assert from 'node:assert/strict';
import { validateProfile, validateSettings } from '../lib/catmonitor-validation.mjs';
import { createCatmonitorService } from '../lib/catmonitor-service.mjs';
import { emptyState, StateError } from '../lib/catmonitor-store.mjs';

const now=Date.parse('2026-10-01T12:00:00Z'), clone=v=>JSON.parse(JSON.stringify(v));
const first='a'.repeat(24),second='b'.repeat(24);
function memoryStore(state){return {configured:true,read:async()=>({state:clone(state),etag:String(state.revision)}),write:async(value,etag)=>{if(etag!==String(state.revision))throw new StateError('REVISION_CONFLICT','Conflict',409);state={...clone(value),revision:value.revision+1};return {state:clone(state),etag:String(state.revision)};}};}

test('muting one desiccant reminder persists across reads without changing care status, cycles, or other alerts',async()=>{
  const state=emptyState(now);
  state.telemetry.devices=[first,second].map((ref,i)=>({ref,provider:'petlibro',name:`Example feeder ${i}`}));
  state.telemetry.observations=[first,second].flatMap(ref=>[
    {id:`desiccant_${ref}`,deviceRef:ref,type:'desiccant_status',at:new Date(now).toISOString(),values:{remainingDays:-3,expired:true}},
    {id:`food_${ref}`,deviceRef:ref,type:'food_supply',at:new Date(now).toISOString(),values:{low:true}},
  ]);
  const store=memoryStore(state),s=createCatmonitorService({store,now:()=>now,env:{}}),before=await s.read();
  const original=before.maintenance.cards.find(c=>c.deviceRef===first&&c.type==='desiccant_replace');
  assert.equal(original.status,'alert');
  const request={operation:'save_settings',revision:0,settings:{maintenance:{byDeviceRef:{[first]:{desiccant_replace:{alertsMuted:true}}}}}};
  await s.mutate(request);
  const muted=await createCatmonitorService({store,now:()=>now,env:{}}).read();
  const card=muted.maintenance.cards.find(c=>c.id===original.id);
  assert.equal(card.alertsMuted,true);
  assert.equal(card.status,original.status);assert.equal(card.cycleKey,original.cycleKey);assert.equal(card.dueAt,original.dueAt);
  assert.deepEqual(muted.maintenanceEvents,[]);
  assert.deepEqual(muted.telemetry,before.telemetry);
  assert.deepEqual(muted.alerts,before.alerts.filter(c=>!(c.deviceRef===first&&c.type==='desiccant_replace')));
  assert.ok(muted.alerts.some(c=>c.deviceRef===second&&c.type==='desiccant_replace'));
  assert.ok(muted.alerts.some(c=>c.deviceRef===first&&c.type==='food_refill'));
  const resumed=await s.mutate({...request,revision:muted.revision,settings:{maintenance:{byDeviceRef:{[first]:{desiccant_replace:{alertsMuted:false}}}}}});
  assert.deepEqual(resumed.alerts,before.alerts);
});

test('mute input requires an explicit boolean and cannot smuggle other fields',()=>{
  for(const alertsMuted of [null,'true',1,{},[]])assert.throws(()=>validateSettings({maintenance:{byDeviceRef:{[first]:{desiccant_replace:{alertsMuted}}}}}),/must be on or off/);
  assert.throws(()=>validateSettings({maintenance:{byDeviceRef:{[first]:{desiccant_replace:{alertsMuted:true,resetCounter:true}}}}}),/unsupported field/);
});

test('a fraction of a can derives wet calories server-side and is never counted twice',async()=>{
  const s=createCatmonitorService({store:memoryStore(emptyState(now)),now:()=>now,env:{}});
  const profile={id:'example',name:'Example',food:{dryName:'Example dry food',dryKcalPerGram:3.894,wetName:'Example stew',wetCanGrams:82,wetKcalPerCan:66,wetCansPerDay:.5,wetKcalPerDay:999,wetWindowStart:'20:00',wetWindowEnd:'21:00',wetSourceUrl:'https://example.com/product'}};
  const saved=await s.mutate({operation:'save_profile',revision:0,profile});
  assert.equal(saved.profiles[0].food.wetKcalPerDay,33);
  assert.equal(saved.profiles[0].food.wetCansPerDay,.5);
  assert.equal(saved.profiles[0].food.dryKcalPerGram,3.894);
  assert.equal(saved.bodyMeasurements.length,0);
  const changed=await s.mutate({operation:'save_profile',revision:saved.revision,profile:{...saved.profiles[0],food:{...saved.profiles[0].food,wetCansPerDay:.25}}});
  assert.equal(changed.profiles[0].food.wetKcalPerDay,16.5);
  assert.equal(changed.profiles[0].food.wetWindowStart,'20:00');
  assert.equal(changed.bodyMeasurements.length,0);
  assert.equal(changed.dietPlans.example.ready,false);
});

test('manual wet calories remain supported, unsafe source links and impossible servings are rejected',()=>{
  const profile={name:'Example'};
  assert.equal(validateProfile({...profile,food:{wetKcalPerDay:40}}).food.wetKcalPerDay,40);
  assert.equal(validateProfile({...profile,food:{wetKcalPerCan:66,wetCansPerDay:0}}).food.wetKcalPerDay,0);
  for(const url of ['javascript:alert(1)','http://example.com','https://user:secret@example.com'])assert.throws(()=>validateProfile({...profile,food:{drySourceUrl:url}}),/HTTPS product page/);
  assert.throws(()=>validateProfile({...profile,food:{wetWindowStart:'25:00'}}),/wet-meal times/);
  assert.throws(()=>validateProfile({...profile,food:{wetKcalPerCan:100,wetCansPerDay:20}}),/exceeds/);
});
