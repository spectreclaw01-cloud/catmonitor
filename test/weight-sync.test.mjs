import test from 'node:test';
import assert from 'node:assert/strict';
import { importIdentifiedWeights, reconcileImportedWeights, retainMeasurements } from '../lib/weight-sync.mjs';
const now=Date.parse('2026-10-01T12:00:00Z');
const profile={id:'example',vendorCatRef:'catref',syncLitterWeights:true,deviceWeightUnit:'kg'};
const baseline={id:'manual1',catId:'example',weightKg:6,measuredAt:'2026-10-01T10:00:00Z',source:'manual'};
const event={id:'visit1',type:'litter_visit',catRef:'catref',at:'2026-10-01T11:00:00Z',values:{assigned:true,weight:{value:6.1,unit:null}}};
test('identified weights require explicit opt-in, confirmed units and a measured baseline',()=>{const result=importIdentifiedWeights({profiles:[profile],measurements:[baseline],telemetry:{events:[event]},now});assert.equal(result.stats.imported,1);assert.equal(result.measurements[0].weightKg,6.1);assert.equal(result.measurements[0].confirmed,true);for(const p of [{...profile,syncLitterWeights:false},{...profile,deviceWeightUnit:null}])assert.equal(importIdentifiedWeights({profiles:[p],measurements:[baseline],telemetry:{events:[event]},now}).stats.imported,0);assert.equal(importIdentifiedWeights({profiles:[profile],telemetry:{events:[event]},now}).stats.imported,0);});
test('unknown cats and wildly different weights never get assigned by mass',()=>{const r=importIdentifiedWeights({profiles:[profile],measurements:[baseline],telemetry:{events:[{...event,id:'u',catRef:null,values:{assigned:false,weight:{value:6}}},{...event,id:'bad',values:{assigned:true,weight:{value:6000}}}]},now});assert.equal(r.stats.imported,0);assert.equal(r.stats.unassigned,1);assert.equal(r.stats.outOfRange,1);});
test('unit conversion is traceable and unchanged bindings deduplicate repeated observations',()=>{const gramProfile={...profile,deviceWeightUnit:'g'},gramEvent={...event,values:{assigned:true,weight:{value:6100}}};const first=importIdentifiedWeights({profiles:[gramProfile],measurements:[baseline],telemetry:{events:[gramEvent]},now});assert.equal(first.measurements[0].weightKg,6.1);assert.equal(first.measurements[0].sourceWeightUnit,'g');assert.equal(first.measurements[0].normalizedWeightUnit,'kg');assert.equal(first.measurements[0].sourceCatRef,profile.vendorCatRef);const next=importIdentifiedWeights({profiles:[gramProfile],measurements:first.measurements,telemetry:{events:[gramEvent]},now});assert.equal(next.stats.imported,0);assert.equal(next.stats.duplicate,1);});

test('passive imports retain deliberate owner baselines when the history reaches its limit',()=>{
  const oldBaseline={...baseline,measuredAt:new Date(now-86400000).toISOString()};
  const events=Array.from({length:4000},(_,i)=>({...event,id:`event${i}`,at:new Date(now-i*1000).toISOString()}));
  const first=importIdentifiedWeights({profiles:[profile],measurements:[oldBaseline],telemetry:{events},now});
  assert.equal(first.measurements.length,4000);assert.ok(first.measurements.some(row=>row.id===oldBaseline.id));
  assert.equal(first.stats.droppedImportedForRetention,1);
  const next=importIdentifiedWeights({profiles:[profile],measurements:first.measurements,telemetry:{events:[{...event,id:'new-event',at:new Date(now).toISOString()}]},now});
  assert.equal(next.stats.missingBaseline,0);assert.equal(next.stats.imported,1);
  const logged=retainMeasurements([...first.measurements,{...oldBaseline,id:'new-manual',measuredAt:new Date(now).toISOString()}]);
  assert.ok(logged.some(row=>row.id===oldBaseline.id));assert.ok(logged.some(row=>row.id==='new-manual'));
});

test('a changed cat or unit binding excludes old imports and rebuilds only compatible confirmed telemetry',()=>{
  const first=importIdentifiedWeights({profiles:[profile],measurements:[baseline],telemetry:{events:[event]},now});
  const remapped={...profile,vendorCatRef:'different-cat'};
  const cleared=reconcileImportedWeights({profiles:[remapped],measurements:first.measurements});
  assert.equal(cleared.removedStaleImports,1);assert.deepEqual(cleared.measurements,[baseline]);
  const changed=importIdentifiedWeights({profiles:[{...profile,deviceWeightUnit:'g'}],measurements:first.measurements,telemetry:{events:[{...event,values:{assigned:true,weight:{value:6100}}}]},now});
  assert.equal(changed.stats.removedStaleImports,1);assert.equal(changed.stats.imported,1);assert.equal(changed.measurements[0].sourceWeightUnit,'g');
  const stopped=reconcileImportedWeights({profiles:[{...profile,syncLitterWeights:false}],measurements:first.measurements});
  assert.equal(stopped.measurements.length,2);
});

test('legacy imports without a verifiable binding are excluded, while manual rows remain',()=>{
  const legacy={id:'legacy',catId:profile.id,weightKg:6.1,measuredAt:event.at,source:'litterbox',confirmed:true,sourceEventId:event.id};
  const result=reconcileImportedWeights({profiles:[profile],measurements:[baseline,legacy]});
  assert.deepEqual(result.measurements,[baseline]);assert.equal(result.removedStaleImports,1);
});
