// REST-only settings verified against AIRPET Android 2.1.9 (730):
// CatBoxService; KeyLockCoroutine/CleanShakeCoroutine; ToggleRepository;
// DeviceSettingsRepository; TimePeriodConversion/Repository; TimeTaskConversion/
// Repository; AddCleanTimerCoroutine; DeodorizationBody2. Research provenance is
// recorded in docs/device-controls.md. These helpers never make network calls.
export const EXTRA_SETTINGS = Object.freeze([
  'child_lock', 'shake', 'deodorant_replaced', 'do_not_disturb', 'indicator_auto_off',
  'add_cleaning_schedule', 'update_cleaning_schedule', 'delete_cleaning_schedule'
]);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = value => Number.isSafeInteger(value) && value >= 0;
const knownSwitch = value => value === 1 ? true : value === 0 ? false : null;
const hour = value => Number.isInteger(value) && value >= 0 && value <= 23;
const minute = value => Number.isInteger(value) && value >= 0 && value <= 59;
const clock = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
const configPath = serial => `/catbox-server/box/config/allConfig?serialNumber=${encodeURIComponent(serial)}`;
const periodTypes = Object.freeze({
  do_not_disturb: { type: 1, list: 'disturbTimeConfigList', id: 'disturbTimeConfigId', label: 'Do not disturb' },
  indicator_auto_off: { type: 0, list: 'lightTimeConfigList', id: 'lightTimeConfigId', label: 'Indicator auto-off', capability: 3 }
});

function fail(code, message, status = 400) {
  const error = new Error(message);
  Object.assign(error, { name: 'AirpetControlError', code, status, expose: true });
  return error;
}
function onlyKeys(params, keys) {
  if (!record(params) || Object.keys(params).some(key => !keys.includes(key)))
    throw fail('INVALID_PARAMETERS', 'This action contains unsupported settings.');
}
function boolean(value) {
  if (typeof value !== 'boolean') throw fail('INVALID_PARAMETERS', 'Choose whether this setting is enabled.');
  return value;
}
function parseTime(value) {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value))
    throw fail('INVALID_PARAMETERS', 'Choose a valid device-clock time in HH:MM format.');
  return value.split(':').map(Number);
}
export function supportsSetting(config, type) {
  return Array.isArray(config?.boxFunctionVOList)
    && config.boxFunctionVOList.some(item => item?.type === type && item?.openSwitch === 1);
}
function requireCapability(config, type) {
  if (!supportsSetting(config, type)) throw fail('SETTING_UNAVAILABLE', 'This litter box does not advertise support for this setting.', 409);
}
function uniqueRows(rows) {
  return new Set(rows.map(row => row.id)).size === rows.length ? rows : null;
}
export function cleaningSchedules(config) {
  if (!Array.isArray(config?.taskConfigList)) return null;
  const rows = [];
  for (const row of config.taskConfigList) {
    if (!record(row) || !id(row.timeTaskConfigId) || !hour(row.timeHour) || !minute(row.timeMinute)
      || !Number.isInteger(row.openSwitch) || row.openSwitch < 0) return null;
    rows.push({ id: row.timeTaskConfigId, enabled: row.openSwitch > 0, time: clock(row.timeHour, row.timeMinute) });
  }
  return uniqueRows(rows);
}
export function timePeriods(config, action) {
  const spec = periodTypes[action];
  if (!spec || !Array.isArray(config?.[spec.list])) return null;
  const rows = [];
  for (const row of config[spec.list]) {
    if (!record(row) || !id(row[spec.id]) || !hour(row.startTimeHour) || !minute(row.startTimeMinute)
      || !hour(row.endTimeHour) || !minute(row.endTimeMinute)
      || !Number.isInteger(row.openSwitch) || row.openSwitch < 0) return null;
    rows.push({ id: row[spec.id], enabled: row.openSwitch > 0,
      startTime: clock(row.startTimeHour, row.startTimeMinute), endTime: clock(row.endTimeHour, row.endTimeMinute) });
  }
  return uniqueRows(rows);
}
export function deodorantStatus(data) {
  return record(data) && Number.isFinite(data.remainingDays) && typeof data.expired === 'boolean'
    ? { remainingDays: data.remainingDays, expired: data.expired } : null;
}
function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return typeof value === 'string' && value ? Date.parse(value) : NaN;
}
function requireRows(rows) {
  if (!rows) throw fail('SETTING_UNAVAILABLE', 'The current schedule settings are unavailable. Refresh the controls.', 409);
  return rows;
}
function selectedRow(rows, selectedId) {
  if (!id(selectedId)) throw fail('INVALID_PARAMETERS', 'Choose an existing schedule.');
  const row = rows.find(item => item.id === selectedId);
  if (!row) throw fail('SETTING_CHANGED', 'The selected schedule changed. Refresh the controls before continuing.', 409);
  return row;
}
function sameFields(actual, expected) {
  return record(actual) && Object.entries(expected).every(([key, value]) => actual[key] === value);
}

export function extraRestActionPlan(action, params, { serial, config = {}, deodorant = {} }) {
  if (action === 'child_lock' || action === 'shake') {
    onlyKeys(params, ['enabled']);
    const enabled = boolean(params.enabled), field = action === 'child_lock' ? 'controlBoardSwitch' : 'litterType';
    if (action === 'shake') requireCapability(config, 4);
    if (knownSwitch(config?.[field]) === null) throw fail('SETTING_UNAVAILABLE', 'The current setting is unavailable. Refresh the controls.', 409);
    return { method: 'PUT', path: '/catbox-server/box/config/switch/update',
      body: { serialNumber: serial, functionType: action === 'child_lock' ? 0 : 6, controlSwitch: enabled ? 1 : 0, optionInt: 1 },
      readPath: configPath(serial), expected: { [field]: enabled ? 1 : 0 } };
  }
  if (action === 'deodorant_replaced') {
    onlyKeys(params, []);
    const before = deodorantStatus(deodorant);
    if (!before) throw fail('SETTING_UNAVAILABLE', 'The current deodorant status is unavailable. Refresh the controls.', 409);
    return { method: 'POST', path: '/catbox-server/app/deodorant-block/replaced', body: { serialNumber: serial },
      readPath: `/catbox-server/app/deodorant-block/status?serialNumber=${encodeURIComponent(serial)}`,
      assess(data) {
        const after = deodorantStatus(data);
        if (!after) return { confirmed: false };
        const confirmed = after.remainingDays > before.remainingDays || (before.expired && !after.expired)
          || timestamp(data.startTime) > timestamp(deodorant.startTime);
        return { confirmed, accepted: !confirmed, values: { deodorant: after },
          message: confirmed ? 'The updated replacement status was confirmed.'
            : 'AIRPET accepted the replacement update. The current replacement status was refreshed.' };
      } };
  }
  if (Object.hasOwn(periodTypes, action)) {
    onlyKeys(params, ['periodId', 'enabled', 'startTime', 'endTime']);
    const spec = periodTypes[action];
    if (spec.capability) requireCapability(config, spec.capability);
    const rows = requireRows(timePeriods(config, action));
    const create = params.periodId === -1;
    if (create && rows.length) throw fail('SETTING_CHANGED', 'A time period already exists. Refresh the controls before changing it.', 409);
    const current = create ? null : selectedRow(rows, params.periodId);
    const enabled = boolean(Object.hasOwn(params, 'enabled') ? params.enabled : current?.enabled);
    const startTime = Object.hasOwn(params, 'startTime') ? params.startTime : current?.startTime;
    const endTime = Object.hasOwn(params, 'endTime') ? params.endTime : current?.endTime;
    const [startTimeHour, startTimeMinute] = parseTime(startTime), [endTimeHour, endTimeMinute] = parseTime(endTime);
    if (startTime === endTime) throw fail('INVALID_PARAMETERS', 'Choose different start and end times.');
    const expected = { enabled, startTime, endTime };
    return { method: create ? 'POST' : 'PUT', path: `/catbox-server/box/config/timePeriod/${create ? 'add' : 'update'}`,
      body: { serialNumber: serial, functionType: spec.type, openSwitch: enabled ? 1 : 0,
        startTimeHour, startTimeMinute, endTimeHour, endTimeMinute, configId: create ? -1 : current.id },
      readPath: configPath(serial), assess(data, acknowledgement) {
        const expectedId = create ? acknowledgement : current.id;
        const found = id(expectedId) ? timePeriods(data, action)?.find(row => row.id === expectedId) : null;
        return { confirmed: sameFields(found, expected) };
      } };
  }
  if (['add_cleaning_schedule', 'update_cleaning_schedule', 'delete_cleaning_schedule'].includes(action)) {
    const create = action === 'add_cleaning_schedule', remove = action === 'delete_cleaning_schedule';
    onlyKeys(params, create ? ['time'] : remove ? ['scheduleId'] : ['scheduleId', 'time', 'enabled']);
    const rows = requireRows(cleaningSchedules(config));
    const current = create ? null : selectedRow(rows, params.scheduleId);
    if (remove) return { method: 'DELETE', path: '/catbox-server/box/config/timePoint/delete',
      body: { serialNumber: serial, functionType: 0, configIdList: [current.id] }, readPath: configPath(serial),
      assess(data) { const after = cleaningSchedules(data); return { confirmed: after !== null && !after.some(row => row.id === current.id) }; } };
    if (!create && !Object.hasOwn(params, 'time') && !Object.hasOwn(params, 'enabled'))
      throw fail('INVALID_PARAMETERS', 'Change the schedule time or enabled setting before saving.');
    const time = Object.hasOwn(params, 'time') ? params.time : current?.time;
    const [timeHour, timeMinute] = parseTime(time);
    const enabled = create ? true : boolean(Object.hasOwn(params, 'enabled') ? params.enabled : current.enabled);
    if (rows.some(row => row.id !== current?.id && row.time === time))
      throw fail('DUPLICATE_SCHEDULE', 'A cleaning schedule already uses this time. Choose another time.', 409);
    return { method: create ? 'POST' : 'PUT', path: `/catbox-server/box/config/timePoint/${create ? 'add' : 'update'}`,
      body: { serialNumber: serial, functionType: 0, openSwitch: enabled ? 1 : 0, timeHour, timeMinute, optionInt: 0, configId: create ? -1 : current.id },
      readPath: configPath(serial), assess(data, acknowledgement) {
        const expectedId = create ? acknowledgement : current.id;
        const found = id(expectedId) ? cleaningSchedules(data)?.find(row => row.id === expectedId) : null;
        return { confirmed: sameFields(found, { enabled, time }) };
      } };
  }
  throw fail('UNSUPPORTED_ACTION', 'This litter-box setting is not supported.');
}

const booleanField = (label, value, required = true) => ({ name: 'enabled', label, type: 'boolean', value, required });
const timeField = (name, label, value = null, required = true) => ({ name, label, type: 'time', value, required });
const rowOptions = rows => rows.map(row => ({ value: row.id, label: `${row.time || `${row.startTime}–${row.endTime}`} · ${row.enabled ? 'On' : 'Off'}` }));

export function extraSettingsCapabilities(config = {}, deodorant = {}) {
  const actions = [], childLockEnabled = knownSwitch(config?.controlBoardSwitch), shakeEnabled = knownSwitch(config?.litterType);
  if (childLockEnabled !== null) actions.push({ id: 'child_lock', label: 'Child lock', kind: 'settings', enabled: true,
    description: 'Lock or unlock the litter box’s physical control buttons.', fields: [booleanField('Child lock', childLockEnabled)] });
  if (supportsSetting(config, 4) && shakeEnabled !== null) actions.push({ id: 'shake', label: 'Shake mode', kind: 'settings', enabled: true,
    description: 'Enable or disable the litter box’s shake mode.', fields: [booleanField('Shake mode', shakeEnabled)] });
  const deodorantValue = deodorantStatus(deodorant);
  if (deodorantValue) actions.push({ id: 'deodorant_replaced', label: 'Deodorant block replaced', kind: 'settings', enabled: true, fields: [],
    description: 'Record a replacement after you have physically installed a new deodorant block.',
    confirmation: 'Confirm you have physically replaced the deodorant block.' });
  const periods = {};
  for (const [action, spec] of Object.entries(periodTypes)) {
    const rows = timePeriods(config, action); periods[action] = rows;
    if (!rows || (spec.capability && !supportsSetting(config, spec.capability))) continue;
    const create = rows.length === 0;
    actions.push({ id: action, label: spec.label, kind: 'settings', enabled: true,
      description: `${action === 'do_not_disturb' ? 'Set a do-not-disturb period.' : 'Set a period when the status indicator turns off.'} Times use the device clock. Leave an existing period’s optional fields unchanged to keep their current values.`,
      fields: [{ name: 'periodId', label: 'Time period', type: 'select', required: true,
        options: create ? [{ value: -1, label: 'New period' }] : rowOptions(rows), value: create ? -1 : rows.length === 1 ? rows[0].id : null },
      booleanField('Enabled', create ? true : null, create), timeField('startTime', 'Start time (device clock)', null, create),
      timeField('endTime', 'End time (device clock)', null, create)] });
  }
  const schedules = cleaningSchedules(config);
  if (schedules) {
    actions.push({ id: 'add_cleaning_schedule', label: 'Add cleaning schedule', kind: 'settings', enabled: true,
      description: 'Add an enabled cleaning time using the litter box’s device clock.',
      fields: [timeField('time', 'Cleaning time (device clock)')] });
    if (schedules.length) {
      const selector = { name: 'scheduleId', label: 'Cleaning schedule', type: 'select', required: true, options: rowOptions(schedules), value: null };
      actions.push({ id: 'update_cleaning_schedule', label: 'Edit cleaning schedule', kind: 'settings', enabled: true,
        description: 'Choose a schedule, then change its time or enabled setting. Omitted settings keep the current values. Times use the device clock.',
        fields: [selector, booleanField('Enabled', null, false), timeField('time', 'New cleaning time (device clock)', null, false)] });
      actions.push({ id: 'delete_cleaning_schedule', label: 'Delete cleaning schedule', kind: 'settings', enabled: true,
        description: 'Remove the selected scheduled cleaning time.', fields: [selector],
        confirmation: 'Confirm you want to delete the selected cleaning schedule.' });
    }
  }
  const timezone = typeof config?.gmtTimeZone === 'string' && /^GMT[+-](?:0\d|1\d|2[0-3]):[0-5]\d$/.test(config.gmtTimeZone) ? config.gmtTimeZone : null;
  return { actions, timezone, values: { childLockEnabled, shakeEnabled: supportsSetting(config, 4) ? shakeEnabled : null,
    deodorant: deodorantValue, cleaningSchedules: schedules, doNotDisturbPeriods: periods.do_not_disturb,
    indicatorOffPeriods: supportsSetting(config, 3) ? periods.indicator_auto_off : null, timezone,
    clockOffsetSeconds: Number.isInteger(config?.offsetSeconds) && Math.abs(config.offsetSeconds) <= 86400 ? config.offsetSeconds : null } };
}
