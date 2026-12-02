import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPetlibroClient, normalizeHistory, normalizePlans, parseDuration } from '../lib/petlibro.mjs';
import { createHandler } from '../api/check.mjs';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const ENV = { PETLIBRO_APP_SN: 'synthetic-app-serial', AIRPET_APP_KEY: 'synthetic-signing-key', AIRPET_APP_ID: 'synthetic-app', AIRPET_PRODUCT_ID: 'synthetic-product', PETLIBRO_EMAIL: 'test@example.invalid', PETLIBRO_PASSWORD: 'test-only-password' };
const DEVICE = { name: 'Example cat', deviceSn: 'SYNTHETIC-SERIAL-1234', productIdentifier: 'PLAF301',
  productName: 'One RFID Smart Feeder', online: true, enableFeedingPlan: true };

function mockFetch(resolve) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(options.body);
    calls.push({ path, body, headers: options.headers });
    const data = await resolve(path, body);
    return { ok: true, status: 200, json: async () => data };
  };
  return { fetchImpl, calls };
}

function normalResponse(path, extra = {}) {
  if (path === '/member/auth/login') return { code: 0, data: { token: 'test-only-token-secret' } };
  if (path === '/device/device/list') return { code: 0, data: [DEVICE] };
  if (Object.hasOwn(extra, path)) return { code: 0, data: extra[path] };
  throw new Error(`Unexpected test path ${path}`);
}

function responseMock() {
  return { headers: {}, statusCode: 200, body: null,
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; } };
}

test('concurrent summaries reuse login/device reads and never disclose credentials or serial', async () => {
  const mock = mockFetch(path => normalResponse(path));
  const client = createPetlibroClient({ ...mock, env: ENV, now: () => NOW });
  const [a, b] = await Promise.all([client.getSummary(), client.getSummary()]);
  assert.deepEqual(a, b);
  assert.deepEqual(mock.calls.map(call => call.path), ['/member/auth/login', '/device/device/list']);
  assert.equal(mock.calls[0].body.password, createHash('md5').update(ENV.PETLIBRO_PASSWORD).digest('hex'));
  assert.equal(mock.calls[0].body.timezone, 'America/Los_Angeles');
  assert.equal(mock.calls[1].headers.token, 'test-only-token-secret');
  assert.equal(a.devices[0].serialMasked, '…1234');
  assert.equal(a.count, 1);
  const json = JSON.stringify(a);
  for (const secret of [ENV.PETLIBRO_EMAIL, ENV.PETLIBRO_PASSWORD, 'test-only-token-secret', DEVICE.deviceSn]) assert.ok(!json.includes(secret));
  assert.ok(json.length < 2000);
});

test('plans preserve timezone, weekday meaning, flags and amounts without any mutation endpoint', async () => {
  const mock = mockFetch(path => normalResponse(path, {
    '/device/feedingPlan/list': [{ id: 7, executionTime: '08:00', grainNum: 3,
      repeatDay: '[1,2,3,4,5,6,7]', enable: false, timezone: 'America/Los_Angeles', label: 'Breakfast', enableAudio: false }],
    '/device/feedingPlan/todayNew': { allSkipped: true },
    '/device/device/baseInfo': {},
    '/device/device/realInfo': { online: false, enableFeedingPlan: false, batteryState: 'normal' },
    '/device/data/grainStatus': { todayFeedingTimes: 2, todayFeedingQuantity: 6, todayEatingTimes: 4, petEatingTime: 210 },
  }));
  const result = await createPetlibroClient({ ...mock, env: ENV, now: () => NOW }).getPlans(0);
  assert.equal(result.plans[0].enabled, false);
  assert.equal(result.plans[0].portions, 3);
  assert.equal(result.plans[0].repeatDayNames[0], 'Monday');
  assert.equal(result.plans[0].repeatDayNames[6], 'Sunday');
  assert.equal(result.device.timezone, 'America/Los_Angeles');
  assert.equal(result.status.online, false);
  assert.equal(result.today.allSkipped, true);
  for (const call of mock.calls.slice(2)) assert.deepEqual(call.body, { id: DEVICE.deviceSn, deviceSn: DEVICE.deviceSn });
  assert.ok(mock.calls.every(call => !/update|add|remove|manualFeed/.test(call.path)));
});

test('history is unfiltered, uses actual portions, distinguishes manual warnings, and paginates a cached snapshot', async () => {
  const rows = Array.from({ length: 7 }, (_, index) => ({ id: index, type: 'GRAIN_OUTPUT_SUCCESS',
    eventType: index === 0 ? 'MANUAL_FEEDING_GRAIN_NOT_ENOUGH' : 'FEEDING_PLAN_SUCCESS',
    recordTime: NOW - (index + 1) * 1000, formatRecordTime: '2026-12-02 03:59',
    actualGrainNum: 1, expectGrainNum: 3 }));
  rows.push({ id: 20, type: 'DETECTION_EVENT', eventType: 'PET_IDENTIFY_LEAVE_EVENT_BIND_PET',
    recordTime: NOW - 10000, formatRecordTime: '2026-12-02 03:59', params: '{"petName":"Example cat","seconds":"01m37s"}' });
  const mock = mockFetch(path => normalResponse(path, { '/device/workRecord/list': [{ recordTime: '2026/12/02', workRecords: rows }] }));
  const client = createPetlibroClient({ ...mock, env: ENV, now: () => NOW });
  const first = await client.getHistory(0, 0), second = await client.getHistory(0, 5);
  const historyCalls = mock.calls.filter(call => call.path === '/device/workRecord/list');
  assert.equal(historyCalls.length, 1);
  assert.equal(historyCalls[0].body.startTime, NOW - 86400000);
  assert.equal(historyCalls[0].body.endTime, NOW);
  assert.ok(!Object.hasOwn(historyCalls[0].body, 'type'));
  assert.equal(first.records.length, 5);
  assert.equal(first.records[0].dispensingSource, 'manual');
  assert.equal(first.records[0].lowFoodWarning, true);
  assert.equal(first.totals.dispensedPortions, 7);
  assert.equal(first.totals.eatingSeconds, 97);
  assert.equal(first.nextOffset, 5);
  assert.equal(second.records.length, 3);
  assert.equal(second.hasMore, false);
  assert.equal(first.completeness.guaranteed, false);
  assert.ok(first.records.every(record => !Object.hasOwn(record, 'consumedGrams')));
});

test('auth failure is not retried and provider messages cannot leak credentials into handler responses', async () => {
  const mock = mockFetch(() => ({ code: 1102, msg: `secret ${ENV.PETLIBRO_EMAIL} ${ENV.PETLIBRO_PASSWORD}`, data: null }));
  const client = createPetlibroClient({ ...mock, env: ENV, now: () => NOW });
  const res = responseMock();
  await createHandler(client)({ method: 'GET', url: '/api/check' }, res);
  assert.equal(mock.calls.length, 1);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.authenticated, false);
  assert.equal(res.body.error.code, 'AUTH_FAILED');
  assert.ok(!JSON.stringify(res.body).includes(ENV.PETLIBRO_PASSWORD));
  assert.ok(!JSON.stringify(res.body).includes(ENV.PETLIBRO_EMAIL));
});

test('an expired read retries once and a persistent auth failure cannot loop', async () => {
  const mock = mockFetch(path => path === '/member/auth/login'
    ? normalResponse(path) : { code: 1009, msg: 'NOT_YET_LOGIN', data: null });
  const client = createPetlibroClient({ ...mock, env: ENV, now: () => NOW });
  await assert.rejects(client.getSummary(), error => error.code === 'AUTH_FAILED');
  assert.equal(mock.calls.filter(call => call.path === '/member/auth/login').length, 2);
  assert.equal(mock.calls.filter(call => call.path === '/device/device/list').length, 2);
  assert.equal(mock.calls.length, 4);
});

test('invalid data stays unknown and the API rejects mutation methods without making calls', async () => {
  assert.equal(parseDuration('1h02m03s'), 3723);
  assert.equal(parseDuration(''), null);
  assert.equal(parseDuration('garbage'), null);
  const plan = normalizePlans([{ id: 1, repeatDay: 'broken' }])[0];
  assert.equal(plan.enabled, null);
  assert.equal(plan.repeatDays, null);
  assert.equal(plan.portions, null);
  const records = normalizeHistory([{ workRecords: [
    { id: 1, type: 'GRAIN_OUTPUT_SUCCESS', recordTime: NOW },
    { id: 1, type: 'GRAIN_OUTPUT_SUCCESS', recordTime: NOW },
  ] }]);
  assert.equal(records.length, 1);
  assert.equal(records[0].actualPortions, null);
  const client = { getSummary() { throw new Error('must not call'); } };
  const res = responseMock();
  await createHandler(client)({ method: 'POST', url: '/api/check' }, res);
  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.Allow, 'GET');
});
