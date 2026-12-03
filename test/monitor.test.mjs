import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createTelemetryMonitor, MONITOR_SCHEDULE_NAME } from '../lib/monitor.mjs';
import { createCatmonitorService, deriveState } from '../lib/catmonitor-service.mjs';
import { emptyState, StateError } from '../lib/catmonitor-store.mjs';
import { createHandler } from '../api/monitor.mjs';

const time = Date.parse('2026-12-01T12:00:00Z');
const iso = value => new Date(value).toISOString();
const clone = value => structuredClone(value);
const metadata = id => ({ name: MONITOR_SCHEDULE_NAME, executionId: id });
const snapshot = (at = time, extra = {}) => ({
  version: 1, collectedAt: iso(at), devices: [], events: [], observations: [],
  feedingPlans: [], cats: [], coverage: [], errors: [], ...extra,
});

function memoryStore(initial = emptyState(time)) {
  let state = clone(initial), writes = 0;
  return {
    configured: true,
    durable: true,
    read: async () => ({ state: clone(state), etag: String(state.revision) }),
    write: async (value, etag) => {
      if (etag !== String(state.revision)) throw new StateError('REVISION_CONFLICT', 'Conflict', 409);
      state = { ...clone(value), revision: value.revision + 1 };
      writes++;
      return { state: clone(state), etag: String(state.revision) };
    },
    get writes() { return writes; },
  };
}

function setup({ initial, collect = async () => snapshot(), now = () => time } = {}) {
  const store = memoryStore(initial);
  const service = createCatmonitorService({ store, collect, now, env: {} });
  const monitor = createTelemetryMonitor({ store, service, now });
  return { store, service, monitor };
}

test('scheduled refresh persists telemetry through the existing service and preserves owner data', async () => {
  const initial = emptyState(time);
  initial.profiles = [{ id: 'example-cat', name: 'Private profile' }];
  initial.settings.notifications.emailEnabled = true;
  let calls = 0;
  const { monitor, store } = setup({ initial, collect: async options => {
    calls++;
    assert.deepEqual(options, { now: time, budgetMs: 40_000 });
    return snapshot();
  } });
  const result = await monitor.run(metadata('execution-1'));
  assert.equal(result.status, 'refreshed');
  assert.equal(calls, 1);
  const saved = (await store.read()).state;
  assert.equal(saved.telemetry.collectedAt, iso(time));
  assert.deepEqual(saved.profiles, initial.profiles);
  assert.deepEqual(saved.settings, initial.settings);
  assert.equal(saved.monitor.scheduledRefresh.lease, null);
  assert.equal(saved.monitor.scheduledRefresh.lastRun.status, 'refreshed');
  assert.equal(store.writes, 3); // Claim, service telemetry save, completion.
  assert.doesNotMatch(JSON.stringify(saved.monitor.scheduledRefresh), /execution-1|Private profile/);
});

test('the service freshness throttle prevents another vendor collection after a recent refresh', async () => {
  const initial = emptyState(time);
  initial.monitor.lastRefreshAt = iso(time - 30_000);
  const { monitor, store } = setup({ initial, collect: async () => assert.fail('No vendor read is needed') });
  assert.equal((await monitor.run(metadata('fresh-run'))).status, 'fresh');
  assert.equal((await store.read()).state.monitor.lastRefreshAt, initial.monitor.lastRefreshAt);
});

test('duplicate deliveries remain deduplicated across worker instances and beyond the freshness window', async () => {
  let clock = time, calls = 0;
  const { monitor, store, service } = setup({ now: () => clock, collect: async () => { calls++; return snapshot(clock); } });
  await monitor.run(metadata('same-execution'));
  clock += 10 * 60_000;
  const restarted = createTelemetryMonitor({ store, service, now: () => clock });
  const writes = store.writes;
  assert.equal((await restarted.run(metadata('same-execution'))).status, 'duplicate');
  assert.equal(calls, 1);
  assert.equal(store.writes, writes);
});

test('conditional leases allow only one concurrent scheduled collector across separate instances', async () => {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const collecting = new Promise(resolve => { entered = resolve; });
  let calls = 0;
  const { monitor, store, service } = setup({ collect: async () => {
    calls++;
    entered();
    await gate;
    return snapshot();
  } });
  const first = monitor.run(metadata('first-run'));
  await collecting;
  const other = createTelemetryMonitor({ store, service, now: () => time });
  assert.equal((await other.run(metadata('other-run'))).status, 'busy');
  assert.equal((await other.run(metadata('first-run'))).status, 'busy');
  assert.equal(calls, 1);
  release();
  assert.equal((await first).status, 'refreshed');
  assert.equal((await store.read()).state.monitor.scheduledRefresh.lease, null);
});

test('an expired lease from an interrupted function does not block the next hourly run', async () => {
  const initial = emptyState(time);
  initial.monitor.scheduledRefresh = { lease: { owner: 'old-worker', key: 'old-run', expiresAt: iso(time - 1) }, recentRuns: [] };
  const { monitor, store } = setup({ initial });
  assert.equal((await monitor.run(metadata('recovered-run'))).status, 'refreshed');
  assert.equal((await store.read()).state.monitor.scheduledRefresh.lease, null);
});

test('an owner save racing with lease acquisition is preserved by conditional retry', async () => {
  const store = memoryStore();
  const write = store.write;
  let collide = true;
  store.write = async (value, etag) => {
    if (collide) {
      collide = false;
      const current = await store.read();
      current.state.profiles = [{ id: 'saved-cat', name: 'Saved during refresh' }];
      await write(current.state, current.etag);
    }
    return write(value, etag);
  };
  const service = createCatmonitorService({ store, collect: async () => snapshot(), now: () => time, env: {} });
  const monitor = createTelemetryMonitor({ store, service, now: () => time });
  await monitor.run(metadata('conflict-run'));
  const saved = (await store.read()).state;
  assert.equal(saved.profiles[0].name, 'Saved during refresh');
  assert.equal(saved.monitor.scheduledRefresh.recentRuns.length, 1);
});

test('completion retries preserve concurrent owner changes', async () => {
  const { monitor, store } = setup();
  const write = store.write;
  let collide = true;
  store.write = async (value, etag) => {
    if (collide && value.monitor?.scheduledRefresh?.lastRun) {
      collide = false;
      const current = await store.read();
      current.state.settings.notifications.inAppEnabled = false;
      await write(current.state, current.etag);
    }
    return write(value, etag);
  };
  await monitor.run(metadata('completion-conflict'));
  const saved = (await store.read()).state;
  assert.equal(saved.settings.notifications.inAppEnabled, false);
  assert.equal(saved.monitor.scheduledRefresh.lease, null);
});

test('an earlier worker cannot release a replacement lease', async () => {
  const store = memoryStore();
  const replacement = { owner: 'replacement-worker', key: 'replacement-run', expiresAt: iso(time + 120_000) };
  const service = { read: async () => {
    const item = await store.read();
    item.state.monitor.scheduledRefresh.lease = replacement;
    await store.write(item.state, item.etag);
    return { ok: true, delivery: { lastRefreshAt: iso(time) }, telemetry: { errors: [] } };
  } };
  const monitor = createTelemetryMonitor({ store, service, now: () => time });
  await assert.rejects(() => monitor.run(metadata('earlier-worker-run')), { code: 'MONITOR_LEASE_LOST' });
  const saved = (await store.read()).state;
  assert.deepEqual(saved.monitor.scheduledRefresh.lease, replacement);
  assert.equal(saved.monitor.scheduledRefresh.recentRuns.length, 0);
});

test('failed refreshes release their lease without storing raw errors and a later run can recover', async () => {
  const store = memoryStore();
  let calls = 0;
  const service = {
    read: async options => {
      assert.deepEqual(options, { refresh: true });
      if (++calls === 1) throw new Error('private vendor error payload');
      return { ok: true, delivery: { lastRefreshAt: iso(time) }, telemetry: { errors: [] } };
    },
    mutate: () => assert.fail('The monitor must never mutate owner settings or devices'),
  };
  const monitor = createTelemetryMonitor({ store, service, now: () => time });
  await assert.rejects(() => monitor.run(metadata('failed-run')), error => error.code === 'MONITOR_REFRESH_INCOMPLETE' && !error.message.includes('private'));
  let saved = (await store.read()).state;
  assert.equal(saved.monitor.scheduledRefresh.lease, null);
  assert.equal(saved.monitor.scheduledRefresh.lastRun.status, 'failed');
  assert.doesNotMatch(JSON.stringify(saved), /private vendor error payload/);
  await assert.rejects(() => monitor.run(metadata('failed-run')), { code: 'MONITOR_REFRESH_INCOMPLETE' });
  assert.equal(calls, 1); // A duplicate cannot hide the failure or repeat its work.
  assert.equal((await monitor.run(metadata('later-run'))).status, 'refreshed');
});

test('partial provider data is saved honestly and marks the scheduled run incomplete', async () => {
  const initial = emptyState(time);
  initial.monitor.lastSuccessfulRefreshAt = iso(time - 3_600_000);
  const { monitor, store } = setup({ initial, collect: async () => snapshot(time, { errors: [{ provider: 'airpet', code: 'DATA_UNAVAILABLE' }] }) });
  await assert.rejects(() => monitor.run(metadata('partial-run')), { code: 'MONITOR_REFRESH_INCOMPLETE' });
  const saved = (await store.read()).state;
  assert.equal(saved.monitor.lastSuccessfulRefreshAt, initial.monitor.lastSuccessfulRefreshAt);
  assert.equal(saved.monitor.scheduledRefresh.lastRun.status, 'partial');
  assert.equal(saved.monitor.scheduledRefresh.lastRun.providerErrorCount, 1);
  assert.equal(saved.telemetry.errors.length, 1);
});

test('receipt history is bounded and an unknown schedule cannot touch storage', async () => {
  const initial = emptyState(time);
  initial.monitor.scheduledRefresh = { lease: null, recentRuns: Array.from({ length: 48 }, (_, i) => ({ key: `prior-${i}`, status: 'refreshed' })) };
  const { monitor, store } = setup({ initial });
  await assert.rejects(() => monitor.run({ name: 'another-job', executionId: 'execution' }), { code: 'INVALID_SCHEDULE_RUN' });
  assert.equal(store.writes, 0);
  await monitor.run(metadata('new-run'));
  const runs = (await store.read()).state.monitor.scheduledRefresh.recentRuns;
  assert.equal(runs.length, 48);
  assert.equal(runs[0].key, 'prior-1');
});

test('the actual schedule SDK rejects ordinary requests before the refresh callback', async () => {
  let calls = 0;
  const handler = createHandler({ monitor: { run: async () => { calls++; } } });
  const response = await handler(new Request('https://example.test/api/monitor', { method: 'POST' }));
  assert.equal(response.status, 400);
  assert.equal(calls, 0);
});

test('the schedule entry point accepts the documented CloudEvent contract and returns no private data', async () => {
  let received;
  const handler = createHandler({ monitor: { run: async value => { received = value; return { private: 'must not be returned' }; } } });
  const request = new Request('https://example.test/api/monitor', { method: 'POST', headers: {
    'ce-specversion': '1.0', 'ce-type': 'com.vercel.schedule.v1beta', 'ce-source': 'test-scheduler',
    'ce-id': 'contract-execution', 'ce-vssscheduledat': iso(time), 'ce-vssscheduleid': 'test-schedule',
    'ce-vssschedulename': MONITOR_SCHEDULE_NAME, 'ce-vssnamespace': 'default',
    'ce-vssschedulesource': 'static', 'ce-vssexpression': '17 * * * *',
  } });
  const response = await handler(request);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '');
  assert.equal(received.executionId, 'contract-execution');
  assert.equal(received.scheduledAt.toISOString(), iso(time));
});

test('deployment configuration gives the worker only a private trigger and an hourly schedule', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const keys = Object.keys(config.functions);
  assert.ok(keys.indexOf('api/monitor.mjs') < keys.indexOf('api/*.mjs'));
  assert.deepEqual(config.functions['api/monitor.mjs'].experimentalTriggers, [{ type: 'schedule/v1beta' }]);
  assert.equal(config.functions['api/monitor.mjs'].maxDuration, 60);
  assert.equal(config.schedules[MONITOR_SCHEDULE_NAME].function, 'api/monitor');
  assert.match(config.schedules[MONITOR_SCHEDULE_NAME].schedule, /^(?:[0-9]|[1-5][0-9]) \* \* \* \*$/);
  assert.equal(config.schedules[MONITOR_SCHEDULE_NAME].path, undefined);
  assert.equal(config.routes, undefined);
  assert.equal(config.rewrites, undefined);
});

test('ordinary state reads expose only safe scheduled-run status and leave email delivery unchanged', () => {
  const state = emptyState(time);
  const before = deriveState(state, { now: time, env: {} });
  assert.equal(before.scheduledRefresh, null);
  state.monitor.scheduledRefresh = {
    lease: { owner: 'private-lease-owner', key: 'private-lease-key' },
    recentRuns: [{ key: 'private-history-key' }],
    lastRun: { key: 'private-execution-key', status: 'partial', completedAt: iso(time), lastRefreshAt: iso(time - 1000), providerErrorCount: 1, privatePayload: 'private-extra-data' },
  };
  const result = deriveState(state, { now: time, env: {} });
  assert.deepEqual(result.scheduledRefresh, { status: 'partial', completedAt: iso(time), lastRefreshAt: iso(time - 1000), providerErrorCount: 1 });
  assert.deepEqual(result.delivery, before.delivery);
  assert.doesNotMatch(JSON.stringify(result), /private-(?:lease|history|execution|extra)/);
  assert.equal(state.monitor.scheduledRefresh.lastRun.key, 'private-execution-key');
  state.monitor.scheduledRefresh.lastRun = { status: 'private-status', completedAt: 'private-time', lastRefreshAt: {}, providerErrorCount: 'private-count' };
  assert.deepEqual(deriveState(state, { now: time, env: {} }).scheduledRefresh, { status: 'unknown', completedAt: null, lastRefreshAt: null, providerErrorCount: null });
});
