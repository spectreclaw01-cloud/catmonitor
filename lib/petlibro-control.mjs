import { createHash } from 'node:crypto';
import { petlibro, PetlibroError, normalizePlans } from './petlibro.mjs';

// Wire requests verified against api.py, services.py, services.yaml, number.py,
// select.py, text.py, and devices/feeders/one_rfid_smart_feeder.py at this commit.
export const PETLIBRO_CONTROL_SOURCE = 'https://github.com/jjjonesjr33/petlibro/tree/132e68d22898467b6b7da9db46e1d8da056a0d31/custom_components/petlibro';
const TIMEZONE = 'America/Los_Angeles';
const MODEL = 'PLAF301';
const MAX_PORTIONS = 48;
const MAX_PLANS = 10;
const own = (object, key) => Object.hasOwn(object, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const boolean = value => typeof value === 'boolean' ? value : null;
const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const string = value => typeof value === 'string' ? value : null;
const first = (...values) => values.find(value => value !== undefined && value !== null) ?? null;
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AMBIGUOUS_ERRORS = new Set(['TIMEOUT', 'NETWORK_ERROR', 'INVALID_RESPONSE', 'UPSTREAM_HTTP']);
const ACTION_FIELDS = {
  manual_feed: ['portions'], lid_open: [], schedule_enabled: ['enabled'], today_enabled: ['enabled'],
  plan_add: ['executionTime', 'portions', 'repeatDays', 'label', 'enableAudio'],
  plan_update: ['planId', 'executionTime', 'portions', 'repeatDays', 'label', 'enableAudio', 'enabled'],
  plan_delete: ['planId'], plan_enabled: ['planId', 'enabled'], plan_today_enabled: ['planId', 'enabled'],
  lid_mode: ['mode'], lid_speed: ['speed'], lid_close_seconds: ['seconds'],
  sound_enabled: ['enabled'], volume: ['volume'], display_enabled: ['enabled'],
  display_text: ['text'], display_icon: ['icon'], desiccant_reset: [],
};

function fail(code, message, status = 400) { throw new PetlibroError(code, message, status); }
function integer(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) fail('INVALID_PARAMS', `${label} must be an integer from ${min} to ${max}.`);
  return value;
}
function boolParam(value, label = 'Enabled') {
  if (typeof value !== 'boolean') fail('INVALID_PARAMS', `${label} must be true or false.`);
  return value;
}
function choice(value, options, label) {
  if (!options.includes(value)) fail('INVALID_PARAMS', `${label} must be one of: ${options.join(', ')}.`);
  return value;
}
function time(value) {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) fail('INVALID_PARAMS', 'Feeding time must use HH:mm, from 00:00 to 23:59.');
  return value;
}
function days(value) {
  if (!Array.isArray(value) || value.length > 7 || !value.every(day => Number.isInteger(day) && day >= 1 && day <= 7) || new Set(value).size !== value.length) fail('INVALID_PARAMS', 'Repeat days must be unique numbers from 1 (Monday) to 7 (Sunday).');
  return [...value].sort((a, b) => a - b);
}
function label(value) {
  if (typeof value !== 'string' || /\s/.test(value)) fail('INVALID_PARAMS', 'A feeding-plan label must be text without spaces.');
  return value;
}
function planId(value) {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(id) || id <= 0) fail('INVALID_PARAMS', 'Choose a valid existing feeding plan.');
  return id;
}

export function petlibroDeviceRef(serial) {
  return createHash('sha256').update(`petlibro:${serial}`).digest('hex').slice(0, 24);
}

function validate(action, input) {
  if (!own(ACTION_FIELDS, action)) fail('ACTION_NOT_SUPPORTED', 'This PETLIBRO action is not supported.');
  if (!object(input) || Object.keys(input).some(key => !ACTION_FIELDS[action].includes(key))) fail('INVALID_PARAMS', 'The action contains unsupported parameters.');
  const params = { ...input };
  if (own(params, 'planId')) params.planId = planId(params.planId);
  if (['plan_update', 'plan_delete', 'plan_enabled', 'plan_today_enabled'].includes(action) && !own(params, 'planId')) fail('INVALID_PARAMS', 'Choose the feeding plan to change.');
  if (['schedule_enabled', 'today_enabled', 'plan_enabled', 'plan_today_enabled', 'sound_enabled', 'display_enabled'].includes(action)) boolParam(params.enabled);
  if (own(params, 'enabled')) boolParam(params.enabled);
  if (action === 'manual_feed' || action === 'plan_add' || own(params, 'portions')) integer(params.portions, 1, MAX_PORTIONS, 'Portions');
  if (action === 'plan_add' || own(params, 'executionTime')) time(params.executionTime);
  if (action === 'plan_add' || own(params, 'repeatDays')) params.repeatDays = days(params.repeatDays);
  if (own(params, 'label')) label(params.label);
  if (own(params, 'enableAudio')) boolParam(params.enableAudio, 'Meal call');
  if (action === 'plan_update' && Object.keys(params).length === 1) fail('INVALID_PARAMS', 'Provide at least one plan field to change.');
  if (action === 'lid_mode') choice(params.mode, ['CUSTOM', 'KEEP_OPEN'], 'Lid mode');
  if (action === 'lid_speed') choice(params.speed, ['SLOW', 'MEDIUM', 'FAST'], 'Lid speed');
  if (action === 'lid_close_seconds') integer(params.seconds, 1, 10, 'Lid closing delay');
  if (action === 'volume') integer(params.volume, 1, 100, 'Volume');
  if (action === 'display_icon') choice(params.icon, [5, 6, 7, 8], 'Display icon');
  if (action === 'display_text') {
    if (typeof params.text !== 'string' || !/^(?!\s*$)[a-zA-Z0-9 ]{1,20}$/.test(params.text)) fail('INVALID_PARAMS', 'Display text must contain 1–20 letters, numbers, or spaces.');
    params.text = params.text.toUpperCase();
  }
  return params;
}

async function snapshot(context) {
  const body = { id: context.serial, deviceSn: context.serial };
  const requests = {
    real: () => context.read('/device/device/realInfo', body),
    basic: () => context.read('/device/device/baseInfo', body),
    attributes: () => context.read('/device/setting/getAttributeSetting', body),
    plans: () => context.read('/device/feedingPlan/list', body),
    today: () => context.read('/device/feedingPlan/todayNew', body),
    matrix: () => context.read('/device/device/getDefaultMatrix', { deviceSn: context.serial }, { method: 'GET' }),
  };
  const names = Object.keys(requests);
  const results = await Promise.allSettled(names.map(name => requests[name]()));
  const data = {}, unavailable = [];
  for (let index = 0; index < names.length; index++) {
    const result = results[index], name = names[index];
    if (result.status === 'rejected' && result.reason?.code === 'AUTH_FAILED') throw result.reason;
    const valid = result.status === 'fulfilled' && (name === 'plans' ? Array.isArray(result.value) && result.value.every(object) : object(result.value));
    if (valid) data[name] = result.value;
    else unavailable.push(name);
  }
  const real = data.real ?? {}, basic = data.basic ?? {}, attributes = data.attributes ?? {}, matrix = data.matrix ?? {};
  const online = first(boolean(real.online), boolean(basic.online));
  const zones = [...new Set((data.plans ?? []).map(plan => string(plan.timezone)).filter(Boolean))];
  const timezone = zones.length === 1 ? zones[0] : zones.length > 1 ? null : string(first(basic.timezone, basic.timeZone, context.device.timezone, context.device.timeZone));
  const values = {
    scheduleEnabled: boolean(first(real.enableFeedingPlan, basic.enableFeedingPlan, context.device.enableFeedingPlan)),
    // allSkipped is a daily aggregate, not a verified persistent enable switch.
    // It may also be true after the day's scheduled meals have completed.
    todayEnabled: null,
    lidOpen: boolean(real.barnDoorState), lidMode: string(first(attributes.coverOpenMode, real.coverOpenMode)),
    lidSpeed: string(first(attributes.coverCloseSpeed, real.coverCloseSpeed)),
    lidCloseSeconds: number(first(attributes.closeDoorTimeSec, real.closeDoorTimeSec)),
    soundEnabled: boolean(first(real.soundSwitch, attributes.soundSwitch)), volume: number(attributes.volume),
    displayEnabled: boolean(first(real.screenDisplaySwitch, attributes.screenDisplaySwitch)),
    displayText: string(matrix.screenLetter), displayIcon: number(matrix.screenDisplayId),
    desiccantRemainingDays: number(first(real.remainingDesiccantDays, basic.remainingDesiccantDays, context.device.remainingDesiccantDays)),
  };
  return { ...data, online, timezone, values, unavailable };
}

const field = (name, label, type, extra = {}) => ({ name, label, type, ...extra });
const selectOptions = (values, labels = values) => values.map((value, index) => ({ value, label: String(labels[index]) }));
const toggle = value => field('enabled', 'Enabled', 'boolean', { value, required: true });
const portions = value => field('portions', 'Feeder portions', 'number', { min: 1, max: MAX_PORTIONS, step: 1, value, required: true });

function descriptors(state, supported) {
  const values = state.values, plans = state.plans ?? [];
  const planChoices = plans.map(plan => ({ value: plan.id, label: `${plan.executionTime ?? 'Time unknown'} · ${plan.label || `Plan ${plan.id}`}` }));
  const planField = field('planId', 'Feeding plan', 'select', { options: planChoices, value: planChoices[0]?.value ?? null, required: true });
  const sharedPlanFields = [
    field('executionTime', 'Time (Los Angeles)', 'time', { required: true }), portions(1),
    field('repeatDays', 'Repeat days', 'days', { options: selectOptions([1, 2, 3, 4, 5, 6, 7], DAYS), value: [1, 2, 3, 4, 5, 6, 7], required: true }),
    field('label', 'Label (no spaces)', 'text', { value: '' }),
    field('enableAudio', 'Play meal call', 'boolean', { value: false }),
  ];
  const actions = [
    { id: 'manual_feed', label: 'Feed now', description: 'Dispense an additional amount immediately. One portion is approximately 20 ml or 1/12 cup; food weight and calories vary.', kind: 'command', fields: [portions(1)], confirmation: 'Review the feeder and portion amount. This immediately adds food to the bowl.' },
    { id: 'lid_open', label: 'Open food-bowl lid', description: 'Ask this feeder to open its RFID bowl lid. It continues to follow its configured lid mode afterward.', kind: 'command', fields: [], confirmation: 'Open this feeder’s food-bowl lid now? Check that the bowl area is clear.' },
    { id: 'schedule_enabled', label: 'Scheduled feeding', description: 'Enable or pause this feeder’s recurring feeding schedule.', kind: 'settings', fields: [toggle(values.scheduleEnabled)], valueKey: 'scheduleEnabled', confirmation: 'This changes whether scheduled meals are dispensed.' },
    { id: 'today_enabled', label: 'Skip or restore today’s meals', description: 'Choose on to restore today’s remaining scheduled meals, or off to skip them.', kind: 'schedule', fields: [field('enabled', 'Restore today’s remaining meals', 'boolean', { value: null, required: true, help: 'Turn on to restore, or off to skip. Make an explicit choice.' })], confirmation: 'This changes the remaining scheduled meals for today.' },
    { id: 'plan_add', label: 'Add feeding plan', description: 'Add an enabled plan using the feeder’s Los Angeles clock. Empty repeat days create a one-time feed.', kind: 'schedule', fields: sharedPlanFields, confirmation: 'Review the time, repeat days, and portions before adding this feeding plan.' },
    { id: 'plan_update', label: 'Edit feeding plan', description: 'Change selected fields while preserving the plan’s other current settings.', kind: 'schedule', fields: [planField, ...sharedPlanFields.map(item => ({ ...item, required: false, value: undefined })), field('enabled', 'Enabled', 'boolean')], confirmation: 'Review the complete feeding plan before saving these changes.' },
    { id: 'plan_enabled', label: 'Enable or pause one plan', description: 'Change whether a recurring feeding plan runs.', kind: 'schedule', fields: [planField, toggle(null)], confirmation: 'This changes whether the selected scheduled meal is dispensed.' },
    { id: 'plan_today_enabled', label: 'Skip or restore one meal today', description: 'Change only today’s event for the selected plan.', kind: 'schedule', fields: [planField, toggle(null)], confirmation: 'This changes the selected meal for today only.' },
    { id: 'plan_delete', label: 'Delete feeding plan', description: 'Permanently remove the selected feeding plan.', kind: 'schedule', fields: [planField], confirmation: 'Permanently delete this feeding plan? Its scheduled meals will stop.' },
    { id: 'lid_mode', label: 'Lid mode', description: 'Use personal mode (CUSTOM), or leave the food-bowl lid open.', kind: 'settings', fields: [field('mode', 'Mode', 'select', { options: selectOptions(['CUSTOM', 'KEEP_OPEN'], ['Personal mode (CUSTOM)', 'Keep open']), value: values.lidMode, required: true })], valueKey: 'lidMode', confirmation: 'Keep-open mode allows other pets to access this bowl. Review the selected mode.' },
    { id: 'lid_speed', label: 'Lid closing speed', description: 'Set how quickly the food-bowl lid closes.', kind: 'settings', fields: [field('speed', 'Speed', 'select', { options: selectOptions(['SLOW', 'MEDIUM', 'FAST'], ['Slow', 'Medium', 'Fast']), value: values.lidSpeed, required: true })], valueKey: 'lidSpeed' },
    { id: 'lid_close_seconds', label: 'Lid closing delay', description: 'Delay after the paired pet leaves before the lid closes.', kind: 'settings', fields: [field('seconds', 'Seconds', 'number', { min: 1, max: 10, step: 1, value: values.lidCloseSeconds, required: true })], valueKey: 'lidCloseSeconds' },
    { id: 'sound_enabled', label: 'Sound', description: 'Enable or disable the feeder’s sound.', kind: 'settings', fields: [toggle(values.soundEnabled)], valueKey: 'soundEnabled' },
    { id: 'volume', label: 'Sound volume', description: 'Set the feeder’s sound level. Use Sound to mute it.', kind: 'settings', fields: [field('volume', 'Volume (%)', 'number', { min: 1, max: 100, step: 1, value: values.volume, required: true })], valueKey: 'volume' },
    { id: 'display_enabled', label: 'Display', description: 'Enable or disable the feeder’s display.', kind: 'settings', fields: [toggle(values.displayEnabled)], valueKey: 'displayEnabled' },
    { id: 'display_text', label: 'Display text', description: 'Show up to 20 letters, numbers, or spaces. Text is displayed in uppercase.', kind: 'settings', fields: [field('text', 'Text', 'text', { maxLength: 20, value: values.displayText ?? '', required: true })] },
    { id: 'display_icon', label: 'Display icon', description: 'Replace the displayed text or icon with a stock icon.', kind: 'settings', fields: [field('icon', 'Icon', 'select', { options: selectOptions([5, 6, 7, 8], ['Heart', 'Dog', 'Cat', 'Elk']), value: values.displayIcon, required: true })] },
    { id: 'desiccant_reset', label: 'Desiccant replaced', description: 'Reset the desiccant reminder after physically replacing the desiccant bag.', kind: 'settings', fields: [], valueKey: 'desiccantRemainingDays', confirmation: 'Confirm that you have replaced the desiccant bag before resetting its reminder.' },
  ];
  return actions.map(({ valueKey, ...action }) => {
    let reason = !supported ? 'Controls are verified only for PLAF301 feeders.' : state.online !== true ? 'The feeder must be freshly reported online.' : null;
    if (!reason && valueKey && values[valueKey] === null) reason = 'The current setting was not reported. Refresh before changing it.';
    if (!reason && action.id === 'today_enabled' && !state.today) reason = 'Today’s feeding events could not be read. Refresh before changing them.';
    if (!reason && action.id.startsWith('plan_') && !state.plans) reason = 'The current feeding plans could not be read.';
    if (!reason && ['plan_update', 'plan_delete', 'plan_enabled', 'plan_today_enabled'].includes(action.id) && !plans.length) reason = 'No feeding plans are available.';
    if (!reason && ['plan_add', 'plan_update'].includes(action.id) && ![TIMEZONE, 'US/Pacific'].includes(state.timezone)) reason = 'The feeder’s Los Angeles schedule timezone could not be verified.';
    if (!reason && action.id === 'plan_add' && plans.length >= MAX_PLANS) reason = 'The feeder already has 10 feeding plans.';
    if (!reason && ['sound_enabled', 'display_enabled'].includes(action.id) && !state.attributes) reason = 'The current setting details could not be read.';
    if (!reason && ['display_text', 'display_icon'].includes(action.id) && !state.matrix) reason = 'The current display content could not be read.';
    return { ...action, enabled: !reason, ...(reason ? { unavailableReason: reason } : {}) };
  });
}

function existingPlan(state, id) {
  const plan = state.plans?.find(value => String(value.id) === String(id));
  if (!plan) fail('PLAN_NOT_FOUND', 'This feeding plan no longer exists on the selected feeder. Refresh the schedule.', 409);
  return plan;
}

function planPayload(serial, params, existing) {
  let currentDays = existing?.repeatDay;
  if (typeof currentDays === 'string') { try { currentDays = JSON.parse(currentDays); } catch { currentDays = null; } }
  const repeatDays = own(params, 'repeatDays') ? params.repeatDays : days(currentDays);
  const payload = {
    id: existing?.id ?? 0, deviceSn: serial,
    executionTime: time(params.executionTime ?? existing?.executionTime),
    repeatDay: JSON.stringify(repeatDays), label: own(params, 'label') ? params.label : (existing?.label ?? ''),
    enable: own(params, 'enabled') ? params.enabled : existing ? boolParam(existing.enable) : true,
    enableAudio: own(params, 'enableAudio') ? params.enableAudio : (existing?.enableAudio ?? false),
    audioTimes: existing?.audioTimes ?? 2,
    grainNum: integer(params.portions ?? existing?.grainNum, 1, MAX_PORTIONS, 'Portions'),
    // Preserve any existing pet association; callers cannot alter it through this action.
    petIds: Array.isArray(existing?.petIds) ? structuredClone(existing.petIds) : [],
  };
  if (!existing) payload.audioTimes = 2;
  return payload;
}

function serialize(serial, action, params, before, requestId) {
  const body = { deviceSn: serial };
  const plan = own(params, 'planId') ? existingPlan(before, params.planId) : null;
  switch (action) {
    case 'manual_feed': return ['/device/device/manualFeeding', { ...body, grainNum: params.portions, requestId: requestId.replaceAll('-', '') }];
    case 'lid_open': return ['/device/device/doorStateChange', { ...body, barnDoorState: true, timeout: 8000 }];
    case 'schedule_enabled': return ['/device/setting/updateFeedingPlanSwitch', { ...body, enable: params.enabled }];
    case 'today_enabled': return ['/device/feedingPlan/enableTodayAll', { ...body, enable: params.enabled }];
    case 'plan_add': return ['/device/feedingPlan/add', planPayload(serial, params)];
    case 'plan_update': return ['/device/feedingPlan/update', planPayload(serial, params, plan)];
    case 'plan_delete': return ['/device/feedingPlan/remove', { ...body, planId: plan.id }];
    case 'plan_enabled': return ['/device/feedingPlan/enable', { ...body, planId: plan.id, enable: params.enabled }];
    case 'plan_today_enabled': return ['/device/feedingPlan/enableTodaySingle', { ...body, planId: plan.id, enable: params.enabled }];
    case 'lid_mode': return ['/device/setting/updateCoverSetting', { ...body, coverOpenMode: params.mode, coverCloseSpeed: null, closeDoorTimeSec: null }];
    case 'lid_speed': return ['/device/setting/updateCoverSetting', { ...body, coverOpenMode: null, coverCloseSpeed: params.speed, closeDoorTimeSec: null }];
    case 'lid_close_seconds': return ['/device/setting/updateCoverSetting', { ...body, coverOpenMode: null, coverCloseSpeed: null, closeDoorTimeSec: params.seconds }];
    case 'volume': return ['/device/setting/updateVolumeSetting', { ...body, volume: params.volume }];
    case 'sound_enabled': return ['/device/setting/updateSoundSetting', { ...body, soundSwitch: params.enabled,
      soundAgingType: before.attributes.soundAgingType ?? 1,
      soundStartTime: before.attributes.soundStartTime ?? null, soundEndTime: before.attributes.soundEndTime ?? null }];
    case 'display_enabled': return ['/device/setting/updateDisplayMatrixSetting', { ...body, screenDisplaySwitch: params.enabled,
      screenDisplayAgingType: before.attributes.screenDisplayAgingType ?? 1,
      screenDisplayStartTime: before.attributes.screenDisplayStartTime ?? null, screenDisplayEndTime: before.attributes.screenDisplayEndTime ?? null }];
    case 'display_text': return ['/device/device/displayMatrix', { ...body, screenDisplayId: null, screenDisplayMatrix: null, screenLetter: params.text }];
    case 'display_icon': return ['/device/device/displayMatrix', { ...body, screenDisplayId: params.icon, screenDisplayMatrix: null, screenLetter: null }];
    case 'desiccant_reset': return ['/device/device/desiccantReset', { ...body, requestId: requestId.replaceAll('-', ''), timeout: 5000 }];
    default: fail('ACTION_NOT_SUPPORTED', 'This PETLIBRO action is not supported.');
  }
}

function planMatches(plan, payload) {
  if (!plan) return false;
  let repeatDay = plan.repeatDay;
  if (Array.isArray(repeatDay)) repeatDay = JSON.stringify(repeatDay);
  return plan.executionTime === payload.executionTime && plan.grainNum === payload.grainNum &&
    repeatDay === payload.repeatDay && plan.enable === payload.enable && plan.enableAudio === payload.enableAudio &&
    (plan.label ?? '') === payload.label && plan.audioTimes === payload.audioTimes;
}

function readableAfter(action, state) {
  if (['manual_feed', 'lid_open'].includes(action)) return object(state.real);
  if (['today_enabled', 'plan_today_enabled'].includes(action)) return object(state.today);
  if (action.startsWith('plan_')) return Array.isArray(state.plans);
  if (['display_text', 'display_icon'].includes(action)) return object(state.matrix);
  if (['lid_mode', 'lid_speed', 'lid_close_seconds', 'volume'].includes(action)) return object(state.attributes);
  const keys = { schedule_enabled: 'scheduleEnabled', sound_enabled: 'soundEnabled', display_enabled: 'displayEnabled', desiccant_reset: 'desiccantRemainingDays' };
  return own(keys, action) && state.values[keys[action]] !== null;
}

function confirmed(action, params, payload, before, after) {
  const mappings = { schedule_enabled: ['scheduleEnabled', 'enabled'],
    lid_mode: ['lidMode', 'mode'], lid_speed: ['lidSpeed', 'speed'], lid_close_seconds: ['lidCloseSeconds', 'seconds'],
    sound_enabled: ['soundEnabled', 'enabled'], volume: ['volume', 'volume'], display_enabled: ['displayEnabled', 'enabled'],
    display_text: ['displayText', 'text'], display_icon: ['displayIcon', 'icon'] };
  if (own(mappings, action)) { const [key, input] = mappings[action]; return after.values[key] === params[input]; }
  if (action === 'lid_open') return after.values.lidOpen === true;
  if (!after.plans && action.startsWith('plan_')) return false;
  if (action === 'plan_delete') return !after.plans.some(plan => String(plan.id) === String(params.planId));
  if (action === 'plan_enabled') return after.plans.find(plan => String(plan.id) === String(params.planId))?.enable === params.enabled;
  if (action === 'plan_update') return after.timezone === before.timezone && planMatches(after.plans.find(plan => String(plan.id) === String(params.planId)), payload);
  if (action === 'plan_add') { const prior = new Set(before.plans.map(plan => String(plan.id))); return after.timezone === before.timezone && after.plans.some(plan => !prior.has(String(plan.id)) && planMatches(plan, payload)); }
  // A successful feed request is not proof that food was dispensed. Today-skip
  // actions and maintenance resets lack a sufficiently verified readback field.
  return false;
}

export function createPetlibroController({ client = petlibro, now = Date.now } = {}) {
  function publicSnapshot(context, state, index) {
    const model = first(context.device.productIdentifier, context.device.productModel, context.device.model);
    return { provider: 'petlibro', device: { index, name: string(first(context.device.deviceName, context.device.name)) ?? 'Feeder',
      ref: petlibroDeviceRef(context.serial), model }, online: state.online,
      actions: descriptors(state, model === MODEL), values: state.values,
      plans: state.plans ? normalizePlans(state.plans) : [], timezone: state.timezone,
      amount: { unit: 'portion', min: 1, max: MAX_PORTIONS, approximateMlPerPortion: 20, approximateCupsPerPortion: 1 / 12,
        note: 'Portions are dispensing volumes. Weight and calories depend on the food and are not measured here.' },
      unavailable: state.unavailable, checkedAt: new Date(now()).toISOString() };
  }

  async function getCapabilities(index = 0) {
    const context = await client.getControlContext(index);
    return publicSnapshot(context, await snapshot(context), index);
  }

  async function performAction(index, action, input, { deviceRef, requestId } = {}) {
    const params = validate(action, input);
    if (typeof requestId !== 'string' || !UUID.test(requestId)) fail('INVALID_REQUEST_ID', 'A valid unique request ID is required.');
    if (typeof deviceRef !== 'string' || !/^[0-9a-f]{24}$/.test(deviceRef)) fail('INVALID_DEVICE_REF', 'Refresh this feeder before sending a control request.', 409);
    const context = await client.getControlContext(index);
    if (petlibroDeviceRef(context.serial) !== deviceRef) fail('DEVICE_CHANGED', 'The device list changed. Refresh and select the feeder again.', 409);
    const model = first(context.device.productIdentifier, context.device.productModel, context.device.model);
    if (model !== MODEL) fail('MODEL_NOT_SUPPORTED', 'Controls are verified only for PLAF301 feeders.', 409);
    const before = await snapshot(context);
    const capability = descriptors(before, true).find(item => item.id === action);
    if (!capability?.enabled) fail('ACTION_UNAVAILABLE', capability?.unavailableReason ?? 'This action is currently unavailable.', 409);
    const [path, payload] = serialize(context.serial, action, params, before, requestId);
    const base = { provider: 'petlibro', action, device: { index, name: string(first(context.device.deviceName, context.device.name)) ?? 'Feeder', ref: deviceRef },
      requestId, checkedAt: new Date(now()).toISOString() };
    try {
      // No write retries: an ambiguous response can follow a successful action.
      await context.write(path, payload);
    } catch (error) {
      if (!AMBIGUOUS_ERRORS.has(error?.code)) throw error;
      return { ...base, ok: false, outcome: 'uncertain', message: 'Could not confirm whether PETLIBRO received the request. Check the feeder before trying again.' };
    }
    let after;
    try { after = await snapshot(context); }
    catch { return { ...base, ok: false, outcome: 'uncertain', message: 'PETLIBRO accepted the request, but its current state could not be read back. Check the feeder before trying again.' }; }
    if (!readableAfter(action, after)) return { ...base, ok: false, outcome: 'uncertain', message: 'PETLIBRO accepted the request, but the required state could not be read back. Check the feeder before trying again.' };
    const verified = confirmed(action, params, payload, before, after);
    const result = publicSnapshot(context, after, index);
    return { ...base, ok: true, outcome: verified ? 'confirmed' : 'accepted',
      message: action === 'manual_feed' ? 'PETLIBRO accepted the feed request. Check feeding history for the actual amount dispensed.'
        : verified ? 'The change was confirmed by a fresh PETLIBRO reading.'
          : 'PETLIBRO accepted the request. Its final effect has not yet been verified; refresh before trying again.',
      values: result.values, plans: result.plans, online: result.online, checkedAt: result.checkedAt };
  }

  return { getCapabilities, performAction };
}

const controller = createPetlibroController();
export const getCapabilities = (...args) => controller.getCapabilities(...args);
export const performAction = (...args) => controller.performAction(...args);
