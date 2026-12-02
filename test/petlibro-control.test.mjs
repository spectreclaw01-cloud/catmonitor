import test from 'node:test';
import assert from 'node:assert/strict';
import { createPetlibroClient, PetlibroError } from '../lib/petlibro.mjs';
import { createPetlibroController, petlibroDeviceRef } from '../lib/petlibro-control.mjs';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const REQUEST_ID = 'a9cef944-8a6f-4b90-b7a5-207c61c99f18';
const ENV = { PETLIBRO_APP_SN: 'synthetic-app-serial', AIRPET_APP_KEY: 'synthetic-signing-key', AIRPET_APP_ID: 'synthetic-app', AIRPET_PRODUCT_ID: 'synthetic-product', PETLIBRO_EMAIL: 'synthetic@example.invalid', PETLIBRO_PASSWORD: 'synthetic-password-only' };
const SERIAL = 'SYNTHETIC-FEEDER-1234';
const OPTIONS = { deviceRef: petlibroDeviceRef(SERIAL), requestId: REQUEST_ID };

function fixture({ onWrite, failAfterWrite = false, model = 'PLAF301', online = true } = {}) {
  const state = {
    device: { name: 'Synthetic feeder', deviceSn: SERIAL, productIdentifier: model, online, timezone: 'America/Los_Angeles' },
    real: { online, enableFeedingPlan: true, barnDoorState: false, soundSwitch: true, screenDisplaySwitch: true, remainingDesiccantDays: 8 },
    basic: { online, timezone: 'America/Los_Angeles' },
    attributes: { coverOpenMode: 'CUSTOM', coverCloseSpeed: 'SLOW', closeDoorTimeSec: 5, volume: 40,
      soundAgingType: 2, soundStartTime: '08:00', soundEndTime: '20:00',
      screenDisplayAgingType: 2, screenDisplayStartTime: '07:00', screenDisplayEndTime: '21:00' },
    matrix: { screenLetter: 'EXAMPLE', screenDisplayId: null },
    plans: [{ id: 71, executionTime: '08:00', grainNum: 1, repeatDay: '[1,2,3,4,5,6,7]', timezone: 'America/Los_Angeles',
      enable: false, label: 'Breakfast', enableAudio: true, audioTimes: 3, petIds: [88] }],
    today: { allSkipped: false },
  };
  const reads = {
    '/device/device/realInfo': 'real', '/device/device/baseInfo': 'basic', '/device/setting/getAttributeSetting': 'attributes',
    '/device/device/getDefaultMatrix': 'matrix', '/device/feedingPlan/list': 'plans', '/device/feedingPlan/todayNew': 'today',
  };
  const calls = [], writes = [];
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url), path = parsed.pathname;
    const body = options.body ? JSON.parse(options.body) : Object.fromEntries(parsed.searchParams);
    calls.push({ path, body, method: options.method, redirect: options.redirect });
    let data;
    if (path === '/member/auth/login') data = { token: 'synthetic-token-only' };
    else if (path === '/device/device/list') data = [structuredClone(state.device)];
    else if (Object.hasOwn(reads, path)) {
      if (failAfterWrite && writes.length) throw new Error('Synthetic readback failure');
      data = structuredClone(state[reads[path]]);
    } else {
      writes.push({ path, body });
      if (onWrite) await onWrite(path, body, state);
      // Successful vendor mutations may omit data entirely.
      return { ok: true, status: 200, json: async () => ({ code: 0 }) };
    }
    return { ok: true, status: 200, json: async () => ({ code: 0, data }) };
  };
  const client = createPetlibroClient({ fetchImpl, env: ENV, now: () => NOW });
  const controller = createPetlibroController({ client, now: () => NOW });
  return { state, calls, writes, client, controller };
}

test('capabilities reuse the read session, use source-exact matrix GET, and disclose no credentials or full serial', async () => {
  const f = fixture();
  await f.client.getSummary();
  const data = await f.controller.getCapabilities(0);
  assert.equal(f.calls.filter(call => call.path === '/member/auth/login').length, 1);
  assert.equal(f.calls.filter(call => call.path === '/device/device/list').length, 2);
  assert.deepEqual(f.calls.find(call => call.path.endsWith('/getDefaultMatrix')), {
    path: '/device/device/getDefaultMatrix', body: { deviceSn: SERIAL }, method: 'GET', redirect: 'error',
  });
  assert.equal(data.device.ref, OPTIONS.deviceRef);
  assert.equal(data.amount.unit, 'portion');
  assert.equal(data.amount.max, 48);
  assert.equal(data.actions.find(action => action.id === 'manual_feed').enabled, true);
  assert.equal(data.actions.find(action => action.id === 'display_icon').enabled, true);
  for (const secret of [SERIAL, ENV.PETLIBRO_EMAIL, ENV.PETLIBRO_PASSWORD, 'synthetic-token-only']) assert.ok(!JSON.stringify(data).includes(secret));
  assert.equal(f.writes.length, 0);
});

test('manual feed sends one exact request and reports acceptance rather than actual dispensing', async () => {
  const f = fixture();
  const result = await f.controller.performAction(0, 'manual_feed', { portions: 2 }, OPTIONS);
  assert.deepEqual(f.writes, [{ path: '/device/device/manualFeeding', body: { deviceSn: SERIAL, grainNum: 2, requestId: REQUEST_ID.replaceAll('-', '') } }]);
  assert.equal(result.ok, true);
  assert.equal(result.outcome, 'accepted');
  assert.match(result.message, /actual amount dispensed/);
});

test('today aggregate never becomes a persistent setting or confirms a skip/restore result', async () => {
  for (const allSkipped of [true, false]) {
    const f = fixture({ onWrite(path, body, state) {
      assert.equal(path, '/device/feedingPlan/enableTodayAll');
      state.today.allSkipped = !body.enable;
    } });
    f.state.today.allSkipped = allSkipped;
    const data = await f.controller.getCapabilities(0);
    const action = data.actions.find(item => item.id === 'today_enabled');
    assert.equal(data.values.todayEnabled, null);
    assert.equal(action.enabled, true);
    assert.deepEqual(action.fields.map(({ name, type, value, required }) => ({ name, type, value, required })), [
      { name: 'enabled', type: 'boolean', value: null, required: true },
    ]);
    await assert.rejects(f.controller.performAction(0, 'today_enabled', {}, OPTIONS), error => error.code === 'INVALID_PARAMS');
    const result = await f.controller.performAction(0, 'today_enabled', { enabled: !allSkipped }, OPTIONS);
    assert.deepEqual(f.writes, [{ path: '/device/feedingPlan/enableTodayAll', body: { deviceSn: SERIAL, enable: !allSkipped } }]);
    assert.equal(result.values.todayEnabled, null);
    assert.equal(result.outcome, 'accepted');
  }
  const unreadable = fixture();
  unreadable.state.today = null;
  const action = (await unreadable.controller.getCapabilities(0)).actions.find(item => item.id === 'today_enabled');
  assert.equal(action.enabled, false);
  await assert.rejects(unreadable.controller.performAction(0, 'today_enabled', { enabled: true }, OPTIONS), error => error.code === 'ACTION_UNAVAILABLE');
  assert.equal(unreadable.writes.length, 0);
});

test('an unrecognized reported lid mode is retained and never relabeled as a supported option', async () => {
  const f = fixture();
  f.state.attributes.coverOpenMode = 'KEEP_CLOSE';
  const data = await f.controller.getCapabilities(0);
  const field = data.actions.find(action => action.id === 'lid_mode').fields[0];
  assert.equal(data.values.lidMode, 'KEEP_CLOSE');
  assert.equal(field.value, 'KEEP_CLOSE');
  assert.equal(field.required, true);
  assert.deepEqual(field.options.map(option => option.value), ['CUSTOM', 'KEEP_OPEN']);
  await assert.rejects(f.controller.performAction(0, 'lid_mode', { mode: 'KEEP_CLOSE' }, OPTIONS), error => error.code === 'INVALID_PARAMS');
  assert.equal(f.writes.length, 0);
});

test('invalid portions, unsupported actions, extra fields, and stale device refs never dispatch a write', async () => {
  const f = fixture();
  for (const portions of [0, 49, 1.5, '2', NaN]) await assert.rejects(f.controller.performAction(0, 'manual_feed', { portions }, OPTIONS), error => error.code === 'INVALID_PARAMS');
  await assert.rejects(f.controller.performAction(0, 'lid_close', {}, OPTIONS), error => error.code === 'ACTION_NOT_SUPPORTED');
  await assert.rejects(f.controller.performAction(0, 'manual_feed', { portions: 1, deviceSn: 'OTHER' }, OPTIONS), error => error.code === 'INVALID_PARAMS');
  f.state.device.deviceSn = 'SYNTHETIC-REPLACEMENT-5678';
  await assert.rejects(f.controller.performAction(0, 'manual_feed', { portions: 1 }, OPTIONS), error => error.code === 'DEVICE_CHANGED');
  assert.equal(f.writes.length, 0);
});

test('offline or unknown-model devices cannot receive controls, and missing setting values disable their actions', async () => {
  const offline = fixture({ online: false });
  await assert.rejects(offline.controller.performAction(0, 'lid_open', {}, OPTIONS), error => error.code === 'ACTION_UNAVAILABLE');
  const other = fixture({ model: 'PLAF109' });
  assert.ok((await other.controller.getCapabilities(0)).actions.every(action => action.enabled === false));
  await assert.rejects(other.controller.performAction(0, 'manual_feed', { portions: 1 }, OPTIONS), error => error.code === 'MODEL_NOT_SUPPORTED');
  const missing = fixture(); delete missing.state.attributes.volume;
  const volume = (await missing.controller.getCapabilities(0)).actions.find(action => action.id === 'volume');
  assert.equal(volume.enabled, false); assert.match(volume.unavailableReason, /not reported/);
  assert.equal(offline.writes.length + other.writes.length + missing.writes.length, 0);
});

test('plan edits preserve current disabled state, repeat days, audio settings, and pet association', async () => {
  const f = fixture({ onWrite(path, body, state) {
    assert.equal(path, '/device/feedingPlan/update');
    state.plans[0] = { ...state.plans[0], ...body };
  } });
  const result = await f.controller.performAction(0, 'plan_update', { planId: '71', portions: 2 }, OPTIONS);
  assert.deepEqual(f.writes[0].body, { id: 71, deviceSn: SERIAL, executionTime: '08:00', repeatDay: '[1,2,3,4,5,6,7]',
    label: 'Breakfast', enable: false, enableAudio: true, audioTimes: 3, grainNum: 2, petIds: [88] });
  assert.equal(result.outcome, 'confirmed');
  await assert.rejects(f.controller.performAction(0, 'plan_delete', { planId: 999 }, OPTIONS), error => error.code === 'PLAN_NOT_FOUND');
  assert.equal(f.writes.length, 1);
});

test('new plans use the source payload, validate local clock/weekdays, and require a readable Pacific timezone', async () => {
  const f = fixture({ onWrite(path, body, state) {
    assert.equal(path, '/device/feedingPlan/add');
    state.plans.push({ ...body, id: 72, timezone: 'America/Los_Angeles' });
  } });
  const result = await f.controller.performAction(0, 'plan_add', { executionTime: '18:30', portions: 1, repeatDays: [7, 1], label: 'Dinner' }, OPTIONS);
  assert.deepEqual(f.writes[0].body, { id: 0, deviceSn: SERIAL, executionTime: '18:30', repeatDay: '[1,7]', label: 'Dinner',
    enable: true, enableAudio: false, audioTimes: 2, grainNum: 1, petIds: [] });
  assert.equal(result.outcome, 'confirmed');
  for (const params of [
    { executionTime: '24:00', portions: 1, repeatDays: [1] },
    { executionTime: '08:00', portions: 1, repeatDays: [1, 1] },
    { executionTime: '08:00', portions: 1, repeatDays: [0] },
  ]) await assert.rejects(f.controller.performAction(0, 'plan_add', params, OPTIONS), error => error.code === 'INVALID_PARAMS');
  f.state.plans.forEach(plan => plan.timezone = 'Europe/London');
  await assert.rejects(f.controller.performAction(0, 'plan_update', { planId: 71, portions: 2 }, OPTIONS), error => error.code === 'ACTION_UNAVAILABLE');
  assert.equal(f.writes.length, 1);
});

test('lid updates preserve unrelated cover settings using the verified null convention', async () => {
  const f = fixture({ onWrite(path, body, state) {
    assert.equal(path, '/device/setting/updateCoverSetting');
    for (const key of ['coverOpenMode', 'coverCloseSpeed', 'closeDoorTimeSec']) if (body[key] !== null) state.attributes[key] = body[key];
  } });
  const result = await f.controller.performAction(0, 'lid_close_seconds', { seconds: 8 }, OPTIONS);
  assert.deepEqual(f.writes[0].body, { deviceSn: SERIAL, coverOpenMode: null, coverCloseSpeed: null, closeDoorTimeSec: 8 });
  assert.equal(f.state.attributes.coverOpenMode, 'CUSTOM');
  assert.equal(result.outcome, 'confirmed');
  await assert.rejects(f.controller.performAction(0, 'lid_speed', { speed: 'fast' }, OPTIONS), error => error.code === 'INVALID_PARAMS');
});

test('sound/display toggles retain the current timing settings and display text follows the source limits', async () => {
  const f = fixture({ onWrite(path, body, state) {
    if (path.endsWith('/updateSoundSetting')) state.real.soundSwitch = body.soundSwitch;
    if (path.endsWith('/updateDisplayMatrixSetting')) state.real.screenDisplaySwitch = body.screenDisplaySwitch;
    if (path.endsWith('/displayMatrix')) state.matrix = { ...state.matrix, ...body };
  } });
  await f.controller.performAction(0, 'sound_enabled', { enabled: false }, OPTIONS);
  assert.deepEqual(f.writes[0].body, { deviceSn: SERIAL, soundSwitch: false, soundAgingType: 2, soundStartTime: '08:00', soundEndTime: '20:00' });
  await f.controller.performAction(0, 'display_enabled', { enabled: false }, OPTIONS);
  assert.deepEqual(f.writes[1].body, { deviceSn: SERIAL, screenDisplaySwitch: false, screenDisplayAgingType: 2, screenDisplayStartTime: '07:00', screenDisplayEndTime: '21:00' });
  const result = await f.controller.performAction(0, 'display_text', { text: 'Hello Cat' }, OPTIONS);
  assert.equal(f.writes[2].body.screenLetter, 'HELLO CAT');
  assert.equal(result.outcome, 'confirmed');
  for (const text of ['', '   ', 'emoji 🐈', 'x'.repeat(21)]) await assert.rejects(f.controller.performAction(0, 'display_text', { text }, OPTIONS), error => error.code === 'INVALID_PARAMS');
});

test('ambiguous write failures are never retried and readback failures remain uncertain', async () => {
  const timedOut = fixture({ onWrite() { throw new PetlibroError('TIMEOUT', 'Synthetic timeout.', 504); } });
  const uncertain = await timedOut.controller.performAction(0, 'manual_feed', { portions: 1 }, OPTIONS);
  assert.equal(uncertain.ok, false); assert.equal(uncertain.outcome, 'uncertain');
  assert.equal(timedOut.writes.length, 1);
  const unreadable = fixture({ failAfterWrite: true });
  const result = await unreadable.controller.performAction(0, 'volume', { volume: 50 }, OPTIONS);
  assert.equal(result.ok, false); assert.equal(result.outcome, 'uncertain');
  assert.equal(unreadable.writes.length, 1);
});

test('the server transport rejects writes outside its separate whitelist and cannot make them through read', async () => {
  const f = fixture(); const context = await f.client.getControlContext(0);
  await assert.rejects(context.write('/member/member/updateInfo', {}), error => error.code === 'ENDPOINT_NOT_ALLOWED');
  await assert.rejects(context.read('/device/device/manualFeeding', { deviceSn: SERIAL, grainNum: 1 }), error => error.code === 'ENDPOINT_NOT_ALLOWED');
  assert.equal(f.writes.length, 0);
});
