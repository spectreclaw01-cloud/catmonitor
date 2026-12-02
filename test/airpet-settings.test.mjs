import test from 'node:test';
import assert from 'node:assert/strict';
import { extraRestActionPlan, extraSettingsCapabilities, cleaningSchedules, timePeriods } from '../lib/airpet-settings.mjs';
import { restActionPlan, executeRestPlan } from '../lib/airpet-control.mjs';

// Synthetic configuration only. The documented app DTOs and call sites supply
// the expected payloads; no test authenticates, opens MQTT, or contacts AIRPET.
const config = {
  controlBoardSwitch: 1, litterType: 1, sensorSwitch: 1, lazyTime: 240,
  boxFunctionVOList: [{ type: 3, openSwitch: 1 }, { type: 4, openSwitch: 1 }],
  taskConfigList: [], disturbTimeConfigList: [], lightTimeConfigList: [],
  gmtTimeZone: 'GMT-07:00', offsetSeconds: -25200, dst: 0
};
const context = { serial: 'synthetic-box', config, deodorant: { remainingDays: 20, expired: false, startTime: null } };
const schedule = (id, timeHour, timeMinute, openSwitch = 1) => ({ timeTaskConfigId: id, timeHour, timeMinute, openSwitch });
const period = { disturbTimeConfigId: 12, openSwitch: 1, startTimeHour: 22, startTimeMinute: 30, endTimeHour: 6, endTimeMinute: 15 };

test('verified lock and shake plans use exact switches and optionInt=1, independently of the cleaning delay', () => {
  const child = restActionPlan('child_lock', { enabled: false }, context);
  assert.equal(child.method, 'PUT');
  assert.equal(child.path, '/catbox-server/box/config/switch/update');
  assert.deepEqual(child.body, { serialNumber: 'synthetic-box', functionType: 0, controlSwitch: 0, optionInt: 1 });
  assert.deepEqual(child.expected, { controlBoardSwitch: 0 });
  const shake = extraRestActionPlan('shake', { enabled: true }, context);
  assert.deepEqual(shake.body, { serialNumber: 'synthetic-box', functionType: 6, controlSwitch: 1, optionInt: 1 });
  assert.deepEqual(shake.expected, { litterType: 1 });
  assert.throws(() => extraRestActionPlan('shake', { enabled: false }, { ...context, config: { ...config, boxFunctionVOList: [] } }), { code: 'SETTING_UNAVAILABLE' });
  assert.throws(() => extraRestActionPlan('shake', { enabled: false }, { ...context, config: { ...config, boxFunctionVOList: [{ type: 4, openSwitch: 0 }] } }), { code: 'SETTING_UNAVAILABLE' });
  assert.throws(() => extraRestActionPlan('child_lock', { enabled: 0 }, context), { code: 'INVALID_PARAMETERS' });
  assert.throws(() => extraRestActionPlan('child_lock', { enabled: false, functionType: 1 }, context), { code: 'INVALID_PARAMETERS' });
  assert.throws(() => extraRestActionPlan('object_detection', { enabled: false }, context), { code: 'UNSUPPORTED_ACTION' });
});

test('capability metadata gates optional features, preserves actual device clock, and requests replacement confirmation', () => {
  const metadata = extraSettingsCapabilities(config, context.deodorant);
  assert.equal(metadata.timezone, 'GMT-07:00');
  assert.equal(metadata.values.clockOffsetSeconds, -25200);
  assert.deepEqual(metadata.values.cleaningSchedules, []);
  assert.equal(metadata.values.childLockEnabled, true);
  const replacement = metadata.actions.find(action => action.id === 'deodorant_replaced');
  assert.match(replacement.confirmation, /physically replaced/);
  assert.deepEqual(replacement.fields, []);
  const dnd = metadata.actions.find(action => action.id === 'do_not_disturb');
  assert.equal(dnd.fields.find(field => field.name === 'periodId').value, -1);
  assert.equal(dnd.fields.find(field => field.name === 'startTime').value, null);
  assert.equal(dnd.fields.find(field => field.name === 'startTime').required, true);
  const restricted = extraSettingsCapabilities({ ...config, boxFunctionVOList: [], gmtTimeZone: 'guessed-region' }, {});
  assert.equal(restricted.timezone, null);
  assert.ok(!restricted.actions.some(action => ['shake', 'indicator_auto_off', 'deodorant_replaced'].includes(action.id)));
  assert.deepEqual(extraSettingsCapabilities({}, {}).actions, []);
});

test('deodorant replacement sends only the serial and reports observed readback without assuming reset days', async () => {
  const plan = extraRestActionPlan('deodorant_replaced', {}, context);
  assert.equal(plan.method, 'POST');
  assert.equal(plan.path, '/catbox-server/app/deodorant-block/replaced');
  assert.deepEqual(plan.body, { serialNumber: 'synthetic-box' });
  const calls = [];
  const result = await executeRestPlan('deodorant_replaced', plan, async (path, options) => {
    calls.push({ path, options });
    return options ? null : { remainingDays: 20, expired: false, startTime: null };
  });
  assert.equal(calls.length, 2);
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.confirmed, false);
  assert.equal(result.ok, true);
  assert.deepEqual(result.values.deodorant, { remainingDays: 20, expired: false });
  const expired = extraRestActionPlan('deodorant_replaced', {}, { ...context, deodorant: { remainingDays: -2, expired: true, startTime: 100 } });
  assert.equal(expired.assess({ remainingDays: 31, expired: false, startTime: 200 }).confirmed, true);
  assert.equal(plan.assess({ remainingDays: 20, expired: false }).confirmed, false);
  assert.equal(plan.assess(null).confirmed, false);
  assert.throws(() => extraRestActionPlan('deodorant_replaced', { remainingDays: 30 }, context), { code: 'INVALID_PARAMETERS' });
});

test('DND and light periods use exact app add/update payloads and current IDs, including overnight periods', () => {
  const add = extraRestActionPlan('do_not_disturb', { periodId: -1, enabled: true, startTime: '22:30', endTime: '06:15' }, context);
  assert.equal(add.method, 'POST');
  assert.equal(add.path, '/catbox-server/box/config/timePeriod/add');
  assert.deepEqual(add.body, { serialNumber: 'synthetic-box', functionType: 1, openSwitch: 1,
    startTimeHour: 22, startTimeMinute: 30, endTimeHour: 6, endTimeMinute: 15, configId: -1 });
  const existing = { ...context, config: { ...config, disturbTimeConfigList: [period] } };
  const update = extraRestActionPlan('do_not_disturb', { periodId: 12, enabled: false }, existing);
  assert.equal(update.method, 'PUT');
  assert.equal(update.path, '/catbox-server/box/config/timePeriod/update');
  assert.deepEqual(update.body, { ...add.body, openSwitch: 0, configId: 12 });
  assert.deepEqual(timePeriods(existing.config, 'do_not_disturb'), [{ id: 12, enabled: true, startTime: '22:30', endTime: '06:15' }]);
  const light = extraRestActionPlan('indicator_auto_off', { periodId: -1, enabled: true, startTime: '23:00', endTime: '07:00' }, context);
  assert.equal(light.body.functionType, 0);
  assert.throws(() => extraRestActionPlan('indicator_auto_off', { periodId: -1, enabled: true, startTime: '23:00', endTime: '07:00' }, { ...context, config: { ...config, boxFunctionVOList: [] } }), { code: 'SETTING_UNAVAILABLE' });
  assert.throws(() => extraRestActionPlan('do_not_disturb', { periodId: 99, enabled: false }, existing), { code: 'SETTING_CHANGED' });
  assert.throws(() => extraRestActionPlan('do_not_disturb', { periodId: -1, enabled: true, startTime: '22:30', endTime: '06:15' }, existing), { code: 'SETTING_CHANGED' });
  assert.throws(() => extraRestActionPlan('do_not_disturb', { periodId: -1, enabled: true, startTime: '24:00', endTime: '06:15' }, context), { code: 'INVALID_PARAMETERS' });
  assert.throws(() => extraRestActionPlan('do_not_disturb', { periodId: -1, enabled: true, startTime: '22:30', endTime: '22:30' }, context), { code: 'INVALID_PARAMETERS' });
  assert.equal(add.assess({ ...config, disturbTimeConfigList: [period] }, 12).confirmed, true);
  assert.equal(add.assess({ ...config, disturbTimeConfigList: [period] }, 99).confirmed, false);
  assert.equal(add.assess({ ...config, disturbTimeConfigList: [period] }, null).confirmed, false);
});

test('cleaning schedules serialize add/update/delete exactly and preserve omitted fresh values', () => {
  const add = extraRestActionPlan('add_cleaning_schedule', { time: '09:05' }, context);
  assert.equal(add.method, 'POST');
  assert.equal(add.path, '/catbox-server/box/config/timePoint/add');
  assert.deepEqual(add.body, { serialNumber: 'synthetic-box', functionType: 0, openSwitch: 1,
    timeHour: 9, timeMinute: 5, optionInt: 0, configId: -1 });
  const rows = [schedule(3, 9, 5, 0), schedule(4, 15, 45, 1)];
  const current = { ...context, config: { ...config, taskConfigList: rows } };
  const update = extraRestActionPlan('update_cleaning_schedule', { scheduleId: 3, time: '10:10' }, current);
  assert.equal(update.method, 'PUT');
  assert.equal(update.path, '/catbox-server/box/config/timePoint/update');
  assert.deepEqual(update.body, { serialNumber: 'synthetic-box', functionType: 0, openSwitch: 0,
    timeHour: 10, timeMinute: 10, optionInt: 0, configId: 3 });
  const enabledOnly = extraRestActionPlan('update_cleaning_schedule', { scheduleId: 3, enabled: true }, current);
  assert.equal(enabledOnly.body.timeHour, 9);
  assert.equal(enabledOnly.body.timeMinute, 5);
  const remove = extraRestActionPlan('delete_cleaning_schedule', { scheduleId: 4 }, current);
  assert.equal(remove.method, 'DELETE');
  assert.equal(remove.path, '/catbox-server/box/config/timePoint/delete');
  assert.deepEqual(remove.body, { serialNumber: 'synthetic-box', functionType: 0, configIdList: [4] });
  assert.equal(remove.assess({ ...config, taskConfigList: [rows[0]] }).confirmed, true);
  assert.equal(remove.assess(null).confirmed, false);
  assert.equal(remove.assess(current.config).confirmed, false);
  assert.deepEqual(cleaningSchedules(current.config), [{ id: 3, enabled: false, time: '09:05' }, { id: 4, enabled: true, time: '15:45' }]);
  assert.throws(() => extraRestActionPlan('add_cleaning_schedule', { time: '09:05' }, current), { code: 'DUPLICATE_SCHEDULE' });
  assert.throws(() => extraRestActionPlan('update_cleaning_schedule', { scheduleId: 3, time: '15:45' }, current), { code: 'DUPLICATE_SCHEDULE' });
  assert.throws(() => extraRestActionPlan('update_cleaning_schedule', { scheduleId: 3 }, current), { code: 'INVALID_PARAMETERS' });
  assert.throws(() => extraRestActionPlan('delete_cleaning_schedule', { scheduleId: '3' }, current), { code: 'INVALID_PARAMETERS' });
  assert.throws(() => extraRestActionPlan('delete_cleaning_schedule', { scheduleId: 99 }, current), { code: 'SETTING_CHANGED' });
  assert.throws(() => extraRestActionPlan('add_cleaning_schedule', { time: '09:05', weekdays: [1] }, context), { code: 'INVALID_PARAMETERS' });
});

test('new schedules are confirmed only by the returned vendor ID and matching readback, never retried', async () => {
  const plan = extraRestActionPlan('add_cleaning_schedule', { time: '09:05' }, context);
  let calls = 0;
  const confirmed = await executeRestPlan('add_cleaning_schedule', plan, async (_path, options) => {
    calls++;
    return options ? 42 : { ...config, taskConfigList: [schedule(42, 9, 5)] };
  });
  assert.equal(calls, 2);
  assert.equal(confirmed.outcome, 'confirmed');
  const wrongId = await executeRestPlan('add_cleaning_schedule', plan, async (_path, options) =>
    options ? 42 : { ...config, taskConfigList: [schedule(43, 9, 5)] });
  assert.equal(wrongId.outcome, 'uncertain');
  calls = 0;
  const interrupted = await executeRestPlan('add_cleaning_schedule', plan, async () => { calls++; throw new Error('synthetic failure'); });
  assert.equal(calls, 1);
  assert.equal(interrupted.outcome, 'uncertain');
});

test('malformed configuration does not expose editable schedule IDs or permit a mutation', () => {
  const bad = { ...config, taskConfigList: [{ timeHour: 9, timeMinute: 5, openSwitch: 1 }],
    disturbTimeConfigList: [{ ...period, disturbTimeConfigId: null }] };
  assert.equal(cleaningSchedules(bad), null);
  assert.equal(timePeriods(bad, 'do_not_disturb'), null);
  const metadata = extraSettingsCapabilities(bad, context.deodorant);
  assert.ok(!metadata.actions.some(action => action.id.includes('cleaning_schedule') || action.id === 'do_not_disturb'));
  assert.throws(() => extraRestActionPlan('add_cleaning_schedule', { time: '09:05' }, { ...context, config: bad }), { code: 'SETTING_UNAVAILABLE' });
  assert.equal(cleaningSchedules({ taskConfigList: [schedule(1, 9, 5), schedule(1, 10, 5)] }), null);
});
