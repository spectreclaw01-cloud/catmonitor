import test from 'node:test';
import assert from 'node:assert/strict';
import {buildBathroomTrends} from '../lib/bathroom-trends.mjs';

const now = Date.parse('2026-08-20T12:00:00Z'), HOUR = 3_600_000;
const profiles = [{id:'cat-a',vendorCatRef:'vendor-a'},{id:'cat-b',vendorCatRef:'vendor-b'}];
const event = (id,hours,extra={}) => ({id,provider:'airpet',source:'vendor',deviceRef:'box-a',type:'litter_visit',
  at:new Date(now-hours*HOUR).toISOString(),catRef:'vendor-a',values:{vendorEventType:3,assigned:true,durationSeconds:40},...extra});
const telemetry = events => ({events,devices:[{ref:'box-a',provider:'airpet'}],coverage:[{provider:'airpet',deviceRef:'box-a',source:'litter_history',to:new Date(now).toISOString(),complete:false}]});

test('separates rolling-day counts and reports only uniquely matched visits',() => {
  const result = buildBathroomTrends({profiles,now,telemetry:telemetry([event('one',1),event('two',2),event('older',25),event('other-cat',3,{catRef:'vendor-b'})])});
  assert.deepEqual(result.byCat['cat-a'].counts,{last24Hours:2,previous24Hours:1,last7Days:3});
  assert.equal(result.byCat['cat-a'].changeLast24Hours,1);
  assert.equal(result.byCat['cat-b'].counts.last24Hours,1);
  assert.equal(result.byCat['cat-a'].lastVisitAt,new Date(now-HOUR).toISOString());
  assert.equal(result.calorieInput,false);
  assert.equal(result.classification,'visits_only');
});

test('unassigned and unmatched observations never become a cat visit or poop count',() => {
  const result = buildBathroomTrends({profiles,now,telemetry:telemetry([
    event('unassigned',1,{values:{vendorEventType:3,assigned:false,weight:{value:6}}}),
    event('unknown-cat',2,{catRef:'unmapped'}),
    event('not-confirmed',3,{type:'litter_observation'}),
    event('wrong-type',4,{values:{assigned:true,vendorEventType:2}}),
  ])});
  assert.equal(result.byCat['cat-a'].counts.last7Days,0);
  assert.deepEqual(result.household.counts,{visitsLast24Hours:2,unassignedVisitsLast24Hours:1,unmatchedVisitsLast24Hours:1,otherObservationsLast24Hours:2});
  assert.match(result.note,/does not establish urination or a bowel movement/);
});

test('deduplicates records and excludes future, outside-window, malformed and foreign counts',() => {
  const valid = event('valid',1);
  const data = telemetry([valid,valid,event('future',-1),event('expired',169),event('bad',0,{at:'not a time'}),
    event('foreign',1,{provider:'other'}),event('untrusted',1,{source:'owner'}),event('',1)]);
  assert.equal(buildBathroomTrends({profiles,now,telemetry:data}).byCat['cat-a'].counts.last7Days,1);
});

test('the last known visit remains visible when it predates the seven-day count window',() => {
  const old = event('old-visit',8*24);
  const result = buildBathroomTrends({profiles,now,telemetry:telemetry([old])});
  assert.equal(result.byCat['cat-a'].lastVisitAt,old.at);
  assert.equal(result.byCat['cat-a'].counts.last7Days,0);
  assert.equal(result.byCat['cat-a'].medianDurationSeconds,null);
});

test('does not treat an unsaturated or nominally complete page as complete coverage',() => {
  const data = telemetry([event('one',1)]);
  Object.assign(data.coverage[0],{returnedCount:1,requestedLimit:50,saturated:false,complete:true});
  const result = buildBathroomTrends({profiles,now,telemetry:data});
  assert.equal(result.byCat['cat-a'].coverage.status,'partial');
  assert.equal(result.byCat['cat-a'].coverage.stale,false);
});

test('no history and a linked cat with no records is unknown, not proof of no urination',() => {
  const result = buildBathroomTrends({profiles,now});
  assert.equal(result.byCat['cat-a'].status,'no_matched_records');
  assert.equal(result.byCat['cat-a'].coverage.status,'unavailable');
  assert.equal(result.byCat['cat-a'].lastVisitAt,null);
  assert.equal(result.byCat['cat-a'].medianDurationSeconds,null);
  assert.match(result.note,/Missing records do not establish/);
});

test('duplicate cat bindings are withheld and unlinked profiles remain unlinked',() => {
  const result = buildBathroomTrends({now,profiles:[...profiles,{id:'duplicate',vendorCatRef:'vendor-a'},{id:'unlinked'}],telemetry:telemetry([event('one',1)])});
  assert.equal(result.byCat['cat-a'].linked,false);
  assert.equal(result.byCat.duplicate.counts.last7Days,0);
  assert.equal(result.byCat.unlinked.status,'unlinked');
  assert.equal(result.household.counts.unmatchedVisitsLast24Hours,1);
});

test('stale or missing device coverage is visible even when another device refreshed',() => {
  const data = telemetry([event('one',1)]);
  data.devices.push({ref:'box-b',provider:'airpet'});
  const result = buildBathroomTrends({profiles,now,telemetry:data});
  assert.equal(result.household.coverage.stale,true);
  assert.match(result.household.coverage.reason,/stale or missing/);
});

test('a failed history refresh is explicit and preserves prior observed counts',() => {
  const data = telemetry([event('one',1)]);
  data.errors = [{provider:'airpet',operation:'records'}];
  const result = buildBathroomTrends({profiles,now,telemetry:data});
  assert.equal(result.byCat['cat-a'].counts.last24Hours,1);
  assert.equal(result.household.coverage.refreshFailed,true);
  assert.match(result.household.coverage.reason,/failed/);
});

test('duration summary excludes invalid units and never exposes uncalibrated mass as weight',() => {
  const data = telemetry([event('one',1),event('two',2,{values:{vendorEventType:3,assigned:true,durationSeconds:60,weight:{value:7,unit:null}}}),
    event('bad-duration',3,{values:{vendorEventType:3,assigned:true,durationSeconds:-4}})]);
  const result = buildBathroomTrends({profiles,now,telemetry:data});
  assert.equal(result.byCat['cat-a'].medianDurationSeconds,50);
  assert.deepEqual(Object.keys(result.byCat['cat-a'].recentVisits[0]),['id','at','durationSeconds']);
});

test('rolling-day boundary belongs to previous day and repeated refresh does not mutate inputs',() => {
  const data = telemetry([event('boundary',24)]), before = JSON.stringify(data);
  const result = buildBathroomTrends({profiles,now,telemetry:data});
  assert.equal(result.byCat['cat-a'].counts.last24Hours,0);
  assert.equal(result.byCat['cat-a'].counts.previous24Hours,1);
  assert.equal(JSON.stringify(data),before);
  assert.deepEqual(buildBathroomTrends({profiles,now,telemetry:data}),result);
});
