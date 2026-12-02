import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMaintenance, mergeTelemetry, normalizeMaintenanceEvents } from '../lib/maintenance.mjs';
import { collectTelemetry, normalizePetlibroTelemetry, normalizeAirpetTelemetry, telemetryDeviceRef } from '../lib/telemetry.mjs';

const DAY = 86400000, NOW = Date.parse('2026-01-23T00:00:00Z');
const f = 'a'.repeat(24), b = 'b'.repeat(24);
const feeder = { ref: f, provider: 'petlibro', name: 'Test feeder', index: 0, feedingPlanEnabled: true };
const box = { ref: b, provider: 'airpet', name: 'Test litter box', index: 0 };
const at = days => new Date(NOW + days * DAY).toISOString();
const log = (id, type, days, details = {}, deviceRef = f) => ({ id, type, deviceRef, at: at(days), details });
const obs = (id, type, days, values, deviceRef = f) => ({ id, type, deviceRef, provider: deviceRef === f ? 'petlibro' : 'airpet', at: at(days), values });
const feed = (id, days, portions) => ({ id, provider: 'petlibro', deviceRef: f, type: 'food_dispensed', at: at(days), source: 'vendor', values: { portions, dispensingSource: 'schedule' } });
const dailyPlan = { id: 'plan', deviceRef: f, enabled: true, portions: 2, repeatDays: [1, 2, 3, 4, 5, 6, 7] };
const card = (result, type) => result.cards.find(value => value.type === type);

test('cold start does not invent intervals, grams, fill levels, or predictions from a binary sufficient signal', () => {
  const result = buildMaintenance({ now: NOW, telemetry: { devices: [feeder, box], feedingPlans: [dailyPlan],
    observations: [obs('sufficient', 'food_supply', 0, { low: false })] } });
  assert.equal(result.cards.length, 7);
  assert.ok(result.cards.every(value => value.status === 'learning' && value.dueAt === null));
  assert.equal(card(result, 'food_refill').estimate.remainingGrams, undefined);
  assert.equal(card(result, 'waste_empty').estimate.measuredFillLevel, undefined);
  assert.ok(card(result, 'food_refill').learning.needed.length);
});

test('calibrated food inventory subtracts actual dispenses once, never eating visits or scheduled meals a second time', () => {
  const event = feed('feed-1', -0.5, 4);
  const result = buildMaintenance({ now: NOW, telemetry: { devices: [feeder, feeder], feedingPlans: [dailyPlan], events: [event, event,
    { ...feed('visit', -0.2, 100), type: 'eating_visit' }] },
    maintenanceEvents: [log('refill', 'food_refill', -1, { remainingGrams: 100 })],
    settings: { byDeviceRef: { [f]: { food_refill: { gramsPerPortion: 5, reserveGrams: 20, leadHours: 24 } } } } });
  const food = card(result, 'food_refill');
  assert.equal(result.cards.filter(value => value.type === 'food_refill').length, 1);
  assert.equal(food.estimate.remainingGrams, 80);
  assert.equal(food.estimate.recordedConsumptionGrams, 20);
  assert.equal(food.estimate.dailyGrams, 10);
  assert.equal(food.dueAt, at(6));
  assert.equal(food.remindAt, at(5));
  assert.equal(food.estimate.measuredHopperLevel, false);
  assert.equal(food.confidence.level, 'low');
  assert.equal(food.cycleKey, 'owner:refill');
});

test('top-ups require a known baseline, while explicit refill amounts restart the inventory ledger', () => {
  const base = { now: NOW, telemetry: { devices: [feeder], feedingPlans: [dailyPlan], events: [feed('before', -2.5, 4), feed('after', -0.5, 2)] },
    settings: { byDeviceRef: { [f]: { food_refill: { gramsPerPortion: 5, capacityGrams: 100 } } } } };
  const known = buildMaintenance({ ...base, maintenanceEvents: [log('start', 'food_refill', -3, { filledToCapacity: true }), log('top', 'food_refill', -2, { addedGrams: 50 })] });
  assert.equal(card(known, 'food_refill').estimate.remainingGrams, 120);
  const unknown = buildMaintenance({ ...base, maintenanceEvents: [log('top', 'food_refill', -2, { addedGrams: 50 })] });
  assert.equal(card(unknown, 'food_refill').dueAt, null);
  const reset = buildMaintenance({ ...base, maintenanceEvents: [log('start', 'food_refill', -3, { remainingGrams: 100 }), log('measured', 'food_refill', -2, { remainingGrams: 70 })] });
  assert.equal(card(reset, 'food_refill').estimate.remainingGrams, 60);
});

test('repeated low-food polls within a cycle count once; separate completed warning cycles support an earlier target', () => {
  const logs = [log('r1', 'food_refill', -22), log('r2', 'food_refill', -12), log('r3', 'food_refill', -2)];
  const observations = [obs('a', 'food_supply', -14, { low: true }), obs('a2', 'food_supply', -13.8, { low: true }),
    obs('a3', 'food_supply', -13.5, { low: true }), obs('b', 'food_supply', -4, { low: true }), obs('current', 'food_supply', 0, { low: false })];
  const result = buildMaintenance({ now: NOW, telemetry: { devices: [feeder], observations }, maintenanceEvents: logs });
  const food = card(result, 'food_refill');
  assert.equal(food.estimate.completedWarningCycles, 2);
  assert.equal(food.estimate.observedWarningIntervalDays, 8);
  assert.equal(food.estimate.earlyFraction, 0.8);
  assert.equal(food.dueAt, at(4.4));
  const oneCycle = buildMaintenance({ now: NOW, telemetry: { devices: [feeder], observations: observations.slice(0, 3) }, maintenanceEvents: logs.slice(0, 2) });
  assert.equal(card(oneCycle, 'food_refill').dueAt, null);
});

test('an explicit low sensor raises a current alert without claiming a remaining amount; a later refill clears stale warnings', () => {
  const telemetry = { devices: [feeder], observations: [obs('low', 'food_supply', -0.2, { low: true })] };
  const active = card(buildMaintenance({ now: NOW, telemetry }), 'food_refill');
  assert.equal(active.status, 'alert');
  assert.equal(active.estimate.sensorLow, true);
  assert.equal(active.estimate.remainingGrams, undefined);
  const completed = card(buildMaintenance({ now: NOW, telemetry, maintenanceEvents: [log('new-refill', 'food_refill', -0.1)] }), 'food_refill');
  assert.notEqual(completed.status, 'alert');
});

test('waste-counter projections isolate reset segments and never turn a reset into confirmed physical emptying', () => {
  const observations = [obs('old0', 'waste_usage', -4, { count: 0, warningCount: 35 }, b),
    obs('old10', 'waste_usage', -3, { count: 10, warningCount: 35 }, b),
    obs('reset', 'waste_usage', -1, { count: 0, warningCount: 35 }, b),
    obs('new2', 'waste_usage', 0, { count: 2, warningCount: 35, vendorPercentage: 4 }, b)];
  const result = buildMaintenance({ now: NOW, telemetry: { devices: [box], observations } });
  const waste = card(result, 'waste_empty');
  assert.equal(waste.estimate.earlyCount, 28);
  assert.equal(waste.estimate.countsPerDay, 2);
  assert.equal(waste.dueAt, at(13));
  assert.equal(waste.cycleKey, 'counter:reset');
  const reset = result.events.find(value => value.type === 'waste_counter_reset');
  assert.equal(reset.values.physicalEmptyConfirmed, false);
  assert.equal(waste.estimate.measuredFillLevel, false);
  assert.ok(waste.basis.some(value => value.includes('not a measured waste volume')));
});

test('logging physical emptying without a vendor reset subtracts the prior counter baseline instead of immediately alerting again', () => {
  const observations = [obs('before', 'waste_usage', -2, { count: 25, warningCount: 35 }, b),
    obs('after', 'waste_usage', 0, { count: 30, warningCount: 35 }, b)];
  const result = buildMaintenance({ now: NOW, telemetry: { devices: [box], observations },
    maintenanceEvents: [log('emptied', 'waste_empty', -1, {}, b)],
    settings: { byDeviceRef: { [b]: { waste_empty: { intervalDays: 3, leadHours: 12 } } } } });
  const waste = card(result, 'waste_empty');
  assert.equal(waste.estimate.countSinceRecordedEmpty, 5);
  assert.equal(waste.status, 'scheduled');
  assert.equal(waste.dueAt, at(2));
  assert.equal(waste.cycleKey, 'owner:emptied');
});

test('cleaning and litter-change intervals require a dated completion, and actual interval history supplies a labeled cadence estimate', () => {
  const settings = { byDeviceRef: { [b]: { litter_change: { intervalDays: 14, leadHours: 48 } } } };
  const missing = buildMaintenance({ now: NOW, telemetry: { devices: [box] }, settings });
  assert.equal(card(missing, 'litter_change').dueAt, null);
  const result = buildMaintenance({ now: NOW, telemetry: { devices: [box] }, settings,
    maintenanceEvents: [log('changed', 'litter_change', -13, {}, b),
      log('clean1', 'litter_clean', -21, {}, b), log('clean2', 'litter_clean', -14, {}, b), log('clean3', 'litter_clean', -7, {}, b)] });
  assert.equal(card(result, 'litter_change').status, 'soon');
  assert.equal(card(result, 'litter_change').dueAt, at(1));
  assert.equal(card(result, 'litter_clean').estimate.intervalDays, 7);
  assert.match(card(result, 'litter_clean').confidence.reason, /recorded maintenance cadence/);
});

test('vendor countdown estimates and notification cycle keys do not drift with hourly polling', () => {
  const first = obs('countdown-start', 'deodorant_status', -1, { remainingDays: 20, expired: false }, b);
  const second = obs('next-hour', 'deodorant_status', -1 + 1 / 24, { remainingDays: 20, expired: false }, b);
  const a = card(buildMaintenance({ now: NOW, telemetry: { devices: [box], observations: [first] } }), 'deodorant_replace');
  const c = card(buildMaintenance({ now: NOW, telemetry: { devices: [box], observations: [first, second] } }), 'deodorant_replace');
  assert.equal(a.dueAt, c.dueAt);
  assert.equal(a.cycleKey, c.cycleKey);
  assert.equal(a.remindAt, at(18));
  assert.equal(a.estimate.precisionDays, 1);
});

test('an unchanged expired vendor counter cannot undo a logged physical replacement', () => {
  const telemetry = { devices: [feeder], observations: [obs('old', 'desiccant_status', -2, { remainingDays: 0, expired: true }),
    obs('still-old', 'desiccant_status', 0, { remainingDays: 0, expired: true })] };
  const result = buildMaintenance({ now: NOW, telemetry, maintenanceEvents: [log('replaced', 'desiccant_replace', -1)],
    settings: { byDeviceRef: { [f]: { desiccant_replace: { intervalDays: 30 } } } } });
  assert.equal(card(result, 'desiccant_replace').status, 'scheduled');
  assert.equal(card(result, 'desiccant_replace').dueAt, at(29));
});

test('telemetry merging deduplicates vendor events, retains distinct sensor history, and preserves devices during partial failure', () => {
  const event = feed('same-event', -1, 2);
  const previous = { collectedAt: at(-1), devices: [feeder], events: [event], observations: [obs('old', 'food_supply', -1, { low: false })] };
  const merged = mergeTelemetry(previous, { collectedAt: at(0), devices: [], events: [event], observations: [obs('new', 'food_supply', 0, { low: true })],
    providerStatus: { petlibro: { available: true, inventoryComplete: false } } });
  assert.equal(merged.events.length, 1);
  assert.equal(merged.observations.length, 2);
  assert.equal(merged.devices.length, 1);
  const bounded = mergeTelemetry(merged, { collectedAt: at(0), events: [feed('latest', 0, 3)] }, { maxEvents: 1 });
  assert.equal(bounded.events[0].id, 'latest');
  assert.equal(normalizeMaintenanceEvents([log('same', 'food_refill', -1), log('same', 'food_refill', -1)]).length, 1);
});

test('maintenance cycle identity survives bounded observation retention and changes only on a reset', () => {
  const initial = mergeTelemetry({}, { collectedAt: at(-2), devices: [box], observations: [obs('cycle-start', 'deodorant_status', -2, { remainingDays: 20 }, b)] }, { maxObservations: 1 });
  const first = card(buildMaintenance({ now: NOW, telemetry: initial }), 'deodorant_replace');
  const trimmed = mergeTelemetry(initial, { collectedAt: at(0), observations: [obs('later', 'deodorant_status', 0, { remainingDays: 18 }, b)] }, { maxObservations: 1 });
  assert.equal(trimmed.observations[0].id, 'later');
  const later = card(buildMaintenance({ now: NOW, telemetry: trimmed }), 'deodorant_replace');
  assert.equal(later.cycleKey, first.cycleKey);
  assert.equal(later.dueAt, first.dueAt);
  const reset = mergeTelemetry(trimmed, { collectedAt: at(1), observations: [obs('reset-reminder', 'deodorant_status', 1, { remainingDays: 30 }, b)] }, { maxObservations: 1 });
  const changed = card(buildMaintenance({ now: NOW + DAY, telemetry: reset }), 'deodorant_replace');
  assert.notEqual(changed.cycleKey, first.cycleKey);
  assert.equal(reset.cycleAnchors[`${b}:deodorant_status`].physicalMaintenanceConfirmed, false);
});

test('normalization preserves binary uncertainty, unknown weight units, and unassigned/unlabeled litter events', () => {
  const pet = normalizePetlibroTelemetry({ device: { deviceName: 'Test' }, serial: 'synthetic-feeder', index: 0,
    real: { surplusGrain: false }, plans: [], at: at(0), from: at(-1) });
  assert.equal(pet.observations.find(row => row.type === 'food_supply').values.low, true);
  const unknown = normalizePetlibroTelemetry({ device: {}, serial: 'synthetic-feeder', index: 0, real: {}, at: at(0), from: at(-1) });
  assert.equal(unknown.observations.find(row => row.type === 'food_supply').values.low, null);
  const litter = normalizeAirpetTelemetry({ device: {}, serial: 'synthetic-box', index: 0, at: at(0), from: at(-1),
    records: [{ recordId: 1, eventTime: NOW - 1000, eventType: 21, confirmed: 0, catInfoId: 0, weight: 8.7, costTime: 50 },
      { recordId: 2, eventTime: NOW - 2000, eventType: 3, confirmed: 1, catInfoId: 99, weight: 6.5, costTime: 180 }] });
  assert.equal(litter.events[0].type, 'litter_observation');
  assert.equal(litter.events[0].catRef, undefined);
  assert.equal(litter.events[0].values.eliminationType, null);
  assert.equal(litter.events[0].values.weight.unit, null);
  assert.equal(litter.events[1].type, 'litter_visit');
  assert.match(litter.events[1].catRef, /^[a-f0-9]{24}$/);
});

test('collector calls only verified data reads and returns hashes rather than credentials or source identifiers', async () => {
  const calls = [], feederSerial = 'private-synthetic-feeder', boxSerial = 'private-synthetic-box';
  const petlibro = {
    async getSummary() { return { devices: [{}] }; },
    async getControlContext() { return { serial: feederSerial, device: { deviceName: 'Feeder', enableFeedingPlan: true },
      read: async (path, body) => { calls.push({ path, body });
        if (path.endsWith('/realInfo')) return { surplusGrain: true, remainingDesiccantDays: 12 };
        if (path.endsWith('/feedingPlan/list')) return [];
        if (path.endsWith('/workRecord/list')) return [{ workRecords: [{ id: 'vendor-feed-secret-id', recordTime: NOW - 1000,
          type: 'GRAIN_OUTPUT_SUCCESS', eventType: 'FEEDING_PLAN_SUCCESS', actualGrainNum: 2 }] }];
        return {}; }, write: async () => { throw new Error('A write must never occur.'); } }; }
  };
  const airpet = {
    async getSession() { return { authenticated: true, token: 'mock-secret-token' }; },
    async request(path, options) { calls.push({ path, method: options.method ?? 'GET' });
      let data = {};
      if (path.endsWith('/device/list')) data = [{ serialNumber: boxSerial, deviceName: 'Box' }];
      else if (path.endsWith('/cat/info')) data = [{ catInfoId: 'vendor-cat-secret-id', nickname: 'Test cat', weight: 7 }];
      else if (path.includes('/box-use-times/')) data = { boxUseTimes: 5, boxFullAlert: 35, percentage: 10 };
      else if (path.includes('/deodorant-block/status')) data = { remainingDays: 20, expired: false };
      else if (path.endsWith('/record/new')) data = [];
      return { status: 200, code: 0, data };
    }
  };
  const result = await collectTelemetry({ now: NOW, clients: { petlibro, airpet } });
  assert.equal(result.devices.length, 2);
  assert.equal(result.cats.length, 1);
  assert.equal(result.events.length, 1);
  assert.equal(result.cats[0].profileWeightKg, null);
  assert.equal(result.devices.find(device => device.provider === 'petlibro').ref, telemetryDeviceRef('petlibro', feederSerial));
  const serialized = JSON.stringify(result);
  for (const privateValue of [feederSerial, boxSerial, 'mock-secret-token', 'vendor-cat-secret-id', 'vendor-feed-secret-id']) assert.ok(!serialized.includes(privateValue));
  assert.ok(calls.every(call => !/im\/login|manualFeeding|switch\/update|replaced|reset|timePoint\/(?:add|update|delete)/.test(call.path)));
  assert.equal(result.providerStatus.petlibro.inventoryComplete, true);
});
