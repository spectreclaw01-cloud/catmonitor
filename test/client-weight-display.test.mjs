import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { emptyState } from '../lib/catmonitor-store.mjs';
import { deriveState } from '../lib/catmonitor-service.mjs';
import { createCatmonitorService } from '../lib/catmonitor-service.mjs';
import { validateProfile } from '../lib/catmonitor-validation.mjs';
import { importIdentifiedWeights } from '../lib/weight-sync.mjs';
import { normalizeAirpetCatProfile } from '../lib/telemetry.mjs';

// Execute the actual display helpers. Reference weights never enter the
// measurement collection, and this harness cannot send a request or a command.
const source=readFileSync(new URL('../catmonitor.js',import.meta.url),'utf8');
const start=source.indexOf('function numeric('),end=source.indexOf('\nconst BODY_FIELDS=',start);
assert.ok(start>=0&&end>start,'Locate weight display helpers');
const helpers=source.slice(start,end),now=Date.parse('2026-10-01T12:00:00Z');
const cat={id:'display-example',name:'Example',vendorCatRef:'a'.repeat(24),displayUnits:{weight:'lb'}};
const checkedAt=new Date(now).toISOString(),reportedAt='2026-10-01T10:30:00.000Z';
const reference={ref:cat.vendorCatRef,provider:'airpet',profileWeight:{value:6.25,unit:null,source:'airpet_profile',status:'unit_unconfirmed',reportedAt},profileWeightKg:null,observedAt:checkedAt};
function fixture({profiles=[cat],measurements=[],cats=[reference],extra={}}={}){
  const state={...emptyState(now),profiles:structuredClone(profiles),measurements:structuredClone(measurements),...extra};
  state.telemetry={...state.telemetry,cats:structuredClone(cats)};
  const monitor={data:state},context=vm.createContext({monitor,Intl,Date});
  new vm.Script(helpers).runInContext(context);
  const f=new vm.Script('({weightDisplayFor,weightCoverage,referenceWeightDisplayFor,dateOnlyText})').runInContext(context);
  return {state,display:profile=>JSON.parse(JSON.stringify(f.weightDisplayFor(profile))),reference:profile=>JSON.parse(JSON.stringify(f.referenceWeightDisplayFor(profile))),coverage:()=>JSON.parse(JSON.stringify(f.weightCoverage())),dateOnlyText:f.dateOnlyText};
}

test('a linked device reference remains visible even without any dated weigh-ins',()=>{
  const f=fixture(),before=structuredClone(f.state),display=f.display(cat),coverage=f.coverage();
  assert.equal(display.kind,'device_reference');assert.equal(display.value,6.25);
  assert.equal(display.unit,null);assert.equal(display.measuredAt,null);assert.equal(display.reportedAt,reportedAt);
  assert.equal(display.source,'AIRPET profile reference');assert.equal(display.forDiet,false);
  assert.equal(coverage.known,1);assert.equal(coverage.total,1);assert.equal(coverage.dated,0);assert.equal(coverage.references,1);
  assert.match(coverage.note,/0 dated measurements · 1 device reference/);
  assert.deepEqual(f.state,before,'Rendering cannot persist a reference as a measurement');
});

test('profile display units and confirmed machine unit do not infer a reference weight unit',()=>{
  const linked={...cat,deviceWeightUnit:'kg',syncLitterWeights:true},f=fixture({profiles:[linked]});
  const display=f.display(linked);
  assert.equal(display.value,6.25);assert.equal(display.unit,null);assert.equal(display.forDiet,false);
});

test('only an explicit reference unit is converted for the selected display units',()=>{
  for(const device of [
    {...reference,profileWeightKg:6.25},
    {...reference,profileWeight:{...reference.profileWeight,value:6250,unit:'g'}},
    {...reference,profileWeight:{...reference.profileWeight,value:6.25,unit:'kg'}},
  ]){
    const display=fixture({cats:[device]}).display(cat);
    assert.ok(Math.abs(display.value-6.25*2.2046226218)<1e-9);assert.equal(display.unit,'lb');
    assert.equal(display.kind,'device_reference');assert.equal(display.forDiet,false);
  }
});

test('an observed profile refresh never becomes a guessed measurement or reading date',()=>{
  const device={...reference,profileWeight:{value:6.25,unit:null}},display=fixture({cats:[device]}).display(cat);
  assert.equal(display.reportedAt,null);assert.equal(display.measuredAt,null);assert.equal(display.observedAt,checkedAt);
});

test('the newest active measured weight takes priority over a newer profile reference',()=>{
  const measurements=[{id:'earlier',catId:cat.id,weightKg:5.9,measuredAt:'2026-09-01T12:00:00Z',source:'manual'},
    {id:'latest',catId:cat.id,weightKg:6.1,measuredAt:'2026-09-20T12:00:00Z',source:'scale'}];
  const f=fixture({measurements,extra:{weightHistory:[{id:'replaced',catId:cat.id,weightKg:20,measuredAt:checkedAt,isCurrent:false}]}}),display=f.display(cat);
  assert.equal(display.kind,'measurement');assert.equal(display.measuredAt,measurements[1].measuredAt);assert.equal(display.reportedAt,null);
  assert.ok(Math.abs(display.value-6.1*2.2046226218)<1e-9);assert.equal(display.forDiet,true);
  assert.equal(f.coverage().dated,1);assert.equal(f.coverage().references,0);
});

test('references require an exact unambiguous cat link and are not guessed from names or visits',()=>{
  const missing={...cat,vendorCatRef:'b'.repeat(24)};
  assert.equal(fixture({profiles:[missing]}).display(missing).kind,'unavailable');
  assert.equal(fixture({cats:[reference,{...reference}]}).display(cat).kind,'unavailable');
  assert.equal(fixture({cats:[]}).display(cat).value,null);
});

test('known reference coverage is separate from dated coverage for mixed households',()=>{
  const other={...cat,id:'display-second',vendorCatRef:'b'.repeat(24)},third={...cat,id:'display-third',vendorCatRef:'c'.repeat(24)};
  const measurements=[{id:'manual',catId:other.id,weightKg:5.8,measuredAt:reportedAt,source:'manual'}];
  const coverage=fixture({profiles:[cat,other,third],measurements}).coverage();
  assert.equal(coverage.known,2);assert.equal(coverage.total,3);assert.equal(coverage.dated,1);assert.equal(coverage.references,1);assert.equal(coverage.missing,1);
});

test('showing reference weights does not create a diet weight or passive-import baseline',()=>{
  const profile={...cat,deviceWeightUnit:'kg',syncLitterWeights:true},f=fixture({profiles:[profile]});
  const data=deriveState(f.state,{now,env:{},configured:true});
  assert.equal(f.display(profile).kind,'device_reference');assert.equal(data.dietPlans[cat.id].currentWeightKg,null);
  assert.equal(data.measurements.length,0);assert.equal(data.bodyTrends[cat.id].weight.value,null);
  const imported=importIdentifiedWeights({profiles:[profile],measurements:data.measurements,now,telemetry:{events:[{
    id:'synthetic-visit',type:'litter_visit',catRef:cat.vendorCatRef,at:reportedAt,values:{assigned:true,weight:{value:6.25,unit:null}},
  }]}});
  assert.equal(imported.measurements.length,0);assert.equal(imported.stats.missingBaseline,1);
});

test('AIRPET profile normalization retains the real reported timestamp without asserting a unit',()=>{
  const row=normalizeAirpetCatProfile({catInfoId:'synthetic-vendor-cat',nickname:'Example',weight:6.25,lastWeigthTimestamp:Date.parse(reportedAt)},checkedAt);
  assert.equal(row.profileWeight.reportedAt,reportedAt);assert.equal(row.observedAt,checkedAt);
  assert.equal(row.profileWeight.source,'airpet_profile');assert.equal(row.profileWeight.status,'unit_unconfirmed');
  assert.equal(row.profileWeight.unit,null);assert.equal(row.profileWeightKg,null);
  assert.ok(!JSON.stringify(row).includes('synthetic-vendor-cat'));
});

test('missing, invalid, or future vendor timestamps stay unknown rather than using collection time',()=>{
  for(const lastWeigthTimestamp of [undefined,null,0,'yesterday',now+60_000]){
    const row=normalizeAirpetCatProfile({catInfoId:'synthetic-vendor-cat',weight:6.25,lastWeigthTimestamp},checkedAt);
    assert.equal(row.profileWeight.reportedAt,null);assert.equal(row.observedAt,checkedAt);
  }
});

test('an explicit screenshot reference displays its known unit and date without making a weigh-in',()=>{
  const profile={...cat,weightReference:{value:14.5,unit:'lb',source:'owner_screenshot',reportedOn:'2026-09-29',notes:'App screenshot; actual weighing time was not supplied.'}};
  const f=fixture({profiles:[profile]}),display=f.display(profile),coverage=f.coverage();
  assert.equal(display.kind,'owner_reference');assert.equal(display.value,14.5);assert.equal(display.unit,'lb');
  assert.equal(display.reportedOn,'2026-09-29');assert.equal(display.measuredAt,null);assert.equal(display.reportedAt,null);assert.equal(display.forDiet,false);
  assert.equal(display.deviceReference.value,reference.profileWeight.value);assert.equal(display.deviceReference.reportedAt,reportedAt);
  assert.equal(coverage.known,1);assert.equal(coverage.dated,0);assert.equal(coverage.ownerReferences,1);assert.equal(coverage.deviceReferences,0);
  assert.match(coverage.note,/0 dated measurements · 1 screenshot reference/);
  assert.equal(f.dateOnlyText(profile.weightReference.reportedOn),'Sep 29, 2026');
  assert.equal(deriveState(f.state,{now,env:{}}).dietPlans[cat.id].currentWeightKg,null);
});

test('a real weigh-in becomes primary while the older screenshot stays available in reference history',()=>{
  const profile={...cat,weightReference:{value:14.5,unit:'lb',source:'owner_screenshot',reportedOn:'2026-09-29'}};
  const f=fixture({profiles:[profile],measurements:[{id:'confirmed-scale',catId:cat.id,weightKg:6.4,source:'scale',measuredAt:reportedAt}]});
  assert.equal(f.display(profile).kind,'measurement');assert.equal(f.reference(profile).kind,'owner_reference');
  assert.equal(f.reference(profile).reportedOn,'2026-09-29');assert.equal(f.coverage().dated,1);
});

test('reference validation preserves date-only provenance and rejects fabricated measurement fields',()=>{
  const weightReference={value:14.5,unit:'lb',source:'owner_screenshot',reportedOn:'2026-09-29',notes:'App screenshot; weighing time unknown.'};
  const validated=validateProfile({...cat,weightReference},now);
  assert.deepEqual(validated.weightReference,weightReference);assert.equal(validated.weightReference.measuredAt,undefined);
  const invalid=[{...weightReference,source:'manual'},{...weightReference,unit:null},{...weightReference,value:0},
    {...weightReference,reportedOn:'2026-02-30'},{...weightReference,reportedOn:'2026-09-29T12:00:00Z'},
    {...weightReference,reportedOn:'2026-10-02'},{...weightReference,measuredAt:reportedAt}];
  for(const value of invalid)assert.throws(()=>validateProfile({...cat,weightReference:value},now),error=>error.code==='INVALID_INPUT');
  const undated=validateProfile({...cat,weightReference:{value:14.5,unit:'lb',source:'owner_screenshot'}},now);
  assert.equal(undated.weightReference.reportedOn,undefined);
});

test('saving a profile reference persists provenance without enabling imports or changing a food schedule',async()=>{
  const weightReference={value:14.5,unit:'lb',source:'owner_screenshot',reportedOn:'2026-09-29',notes:'Historical app display, actual weighing time unknown.'};
  const profile={...cat,deviceWeightUnit:null,syncLitterWeights:false,food:{dryKcalPerGram:4,wetKcalPerDay:80,treatsKcalPerDay:0},meals:{count:3,times:['06:00','14:00','22:00']},weightReference};
  let state=emptyState(now),writes=0;
  const store={configured:true,read:async()=>({state:structuredClone(state),etag:String(state.revision)}),write:async(next,etag)=>{assert.equal(etag,String(state.revision));writes++;state={...structuredClone(next),revision:state.revision+1};return {state:structuredClone(state),etag:String(state.revision)};}};
  const service=createCatmonitorService({store,now:()=>now,env:{},collect:async()=>{throw new Error('This test must not read a device.');}});
  const out=await service.mutate({operation:'save_profile',revision:0,profile});
  assert.equal(writes,1);assert.deepEqual(out.profiles[0].weightReference,weightReference);
  assert.deepEqual(out.profiles[0].food,profile.food);assert.deepEqual(out.profiles[0].meals,profile.meals);
  assert.equal(out.measurements.length,0);assert.equal(out.weightHistory.length,0);assert.equal(out.dietPlans[cat.id].currentWeightKg,null);
  assert.equal(out.profiles[0].deviceWeightUnit,null);assert.equal(out.profiles[0].syncLitterWeights,false);
});

test('the actual profile select fields preserve every accepted activity and goal alias on unrelated saves',()=>{
  function extract(name){const begin=source.indexOf('function '+name+'(');assert.ok(begin>=0,name);const remaining=source.slice(begin),next=remaining.slice(1).search(/\n(?:async )?function /);assert.ok(next>=0,name+' end');return remaining.slice(0,next+1);}
  function element(tag){return {tagName:tag,children:[],value:'',append(...children){this.children.push(...children);},setAttribute(name,value){this[name]=String(value);}};}
  const context=vm.createContext({document:{createElement:element}});
  new vm.Script(['node','field','value','profileChoiceOptions'].map(extract).join('\n')).runInContext(context);
  const fields=new vm.Script('({field,value,profileChoiceOptions})').runInContext(context);
  const accepted={activity:['low','moderate','high','inactive','typical','active'],goal:['maintain','weight_loss','lose','loss','weight_gain','gain']};
  const canonical={moderate:'typical',inactive:'low',active:'high',weight_loss:'lose',loss:'lose',weight_gain:'gain'};
  for(const [kind,values]of Object.entries(accepted))for(const saved of values){
    const form={_fields:new Map()},grid=element('div'),options=fields.profileChoiceOptions(kind,saved);
    const input=fields.field(form,grid,kind,kind,{type:'select',value:saved,options});
    assert.equal(fields.value(form,kind),saved,kind+' must retain '+saved);
    const alternatives=(kind==='activity'?['low','typical','high']:['maintain','lose','gain']).filter(choice=>choice!==(canonical[saved]||saved));
    for(const next of alternatives){const index=input._choices.findIndex(choice=>choice.value===next);assert.ok(index>=0,'Offer '+next);input.value=String(index);assert.equal(fields.value(form,kind),next,'An explicit selection changes normally');}
  }
});
