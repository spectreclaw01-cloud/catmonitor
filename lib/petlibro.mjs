import { createHash } from 'node:crypto';
import { createSessionCache } from './session-cache.mjs';

// The cloud API is unofficial. Existing GET views remain read-only; the server-only
// control transport has a separate allowlist used by petlibro-control.mjs.
// Sources: jjjonesjr33/petlibro api.py; scarter4work/petlibro-mcp-server client.py/history.py.
const BASE_URL = 'https://api.us.petlibro.com';
const TIMEZONE = 'America/Los_Angeles';
const READ_PATHS = new Set([
  '/device/device/list', '/device/device/baseInfo', '/device/device/realInfo',
  '/device/data/grainStatus', '/device/feedingPlan/list',
  '/device/feedingPlan/todayNew', '/device/workRecord/list',
  '/device/setting/getAttributeSetting', '/device/device/getDefaultMatrix',
]);
const CONTROL_PATHS = new Set([
  '/device/device/manualFeeding', '/device/device/doorStateChange',
  '/device/setting/updateFeedingPlanSwitch', '/device/feedingPlan/enableTodayAll',
  '/device/feedingPlan/add', '/device/feedingPlan/update', '/device/feedingPlan/remove',
  '/device/feedingPlan/enable', '/device/feedingPlan/enableTodaySingle',
  '/device/setting/updateCoverSetting', '/device/setting/updateSoundSetting',
  '/device/setting/updateVolumeSetting', '/device/setting/updateDisplayMatrixSetting',
  '/device/device/displayMatrix', '/device/device/desiccantReset',
]);
const AUTH_CODES = new Set([1009, 1102]);
const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const num = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const bool = value => typeof value === 'boolean' ? value : null;
const str = value => typeof value === 'string' ? value : null;

export class PetlibroError extends Error {
  constructor(code, message, status = 502, upstreamCode = null) {
    super(message);
    this.name = 'PetlibroError';
    this.code = code;
    this.status = status;
    this.upstreamCode = num(upstreamCode);
  }
}

function maskSerial(value) {
  if (typeof value !== 'string' || !value) return null;
  return value.length > 4 ? `…${value.slice(-4)}` : '••••';
}

export function summarizeDevice(raw, index = 0) {
  return {
    index, name: str(raw.deviceName ?? raw.name), model: str(raw.productIdentifier ?? raw.productModel ?? raw.model),
    modelName: str(raw.productName), serialMasked: maskSerial(raw.deviceSn),
    online: bool(raw.online), timezone: str(raw.timezone ?? raw.timeZone),
    feedingPlanEnabled: bool(raw.enableFeedingPlan),
  };
}

export function normalizePlans(data) {
  if (!Array.isArray(data)) throw new PetlibroError('INVALID_RESPONSE', 'PETLIBRO returned an unexpected schedule format.');
  return data.map(raw => {
    if (!isObject(raw)) throw new PetlibroError('INVALID_RESPONSE', 'PETLIBRO returned an invalid schedule row.');
    let repeatDays = raw.repeatDay;
    if (typeof repeatDays === 'string') {
      try { repeatDays = JSON.parse(repeatDays); } catch { repeatDays = null; }
    }
    if (!Array.isArray(repeatDays) || !repeatDays.every(day => Number.isInteger(day) && day >= 1 && day <= 7)) repeatDays = null;
    return {
      id: raw.id ?? null, label: str(raw.label), enabled: bool(raw.enable),
      executionTime: str(raw.executionTime), timezone: str(raw.timezone),
      portions: num(raw.grainNum), repeatDays,
      repeatDayNames: repeatDays?.map(day => DAY_NAMES[day - 1]) ?? null,
      enableAudio: bool(raw.enableAudio), audioTimes: num(raw.audioTimes),
    };
  }).sort((a, b) => (a.executionTime ?? '').localeCompare(b.executionTime ?? ''));
}

export function parseDuration(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value.trim());
  if (!match || !match.slice(1).some(part => part !== undefined)) return null;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

export function normalizeHistory(data) {
  if (!Array.isArray(data)) throw new PetlibroError('INVALID_RESPONSE', 'PETLIBRO returned an unexpected history format.');
  const records = [];
  const seen = new Set();
  for (const day of data) {
    if (!isObject(day) || !Array.isArray(day.workRecords)) throw new PetlibroError('INVALID_RESPONSE', 'PETLIBRO history is missing its record list.');
    for (const raw of day.workRecords) {
      if (!isObject(raw)) throw new PetlibroError('INVALID_RESPONSE', 'PETLIBRO returned an invalid history record.');
      const id = raw.id ?? null;
      if (id !== null && seen.has(String(id))) continue;
      if (id !== null) seen.add(String(id));
      let params = raw.params;
      if (typeof params === 'string') { try { params = JSON.parse(params); } catch { params = {}; } }
      if (!isObject(params)) params = {};
      const eventType = str(raw.eventType);
      const visit = eventType === 'PET_IDENTIFY_LEAVE_EVENT_BIND_PET';
      const dispense = raw.type === 'GRAIN_OUTPUT_SUCCESS';
      const timestamp = num(raw.recordTime);
      const date = timestamp === null ? null : new Date(timestamp);
      const seconds = visit ? (parseDuration(params.seconds) ?? parseDuration(/ate for ([0-9hms]+)/.exec(raw.content ?? '')?.[1])) : null;
      records.push({
        id, type: str(raw.type), eventType,
        recordedAtMs: timestamp,
        recordedAtUtc: date && Number.isFinite(date.valueOf()) ? date.toISOString() : null,
        deviceLocalTime: str(raw.formatRecordTime),
        kind: visit ? 'eating_visit' : dispense ? 'dispense' : 'other',
        dispensingSource: !dispense ? null : eventType?.startsWith('MANUAL_FEEDING_') ? 'manual'
          : eventType?.startsWith('FEEDING_PLAN_') ? 'schedule' : 'unknown',
        actualPortions: dispense ? num(raw.actualGrainNum) : null,
        expectedPortions: dispense ? num(raw.expectGrainNum) : null,
        eatingDurationSeconds: seconds, petName: str(params.petName),
        lowFoodWarning: ['FEEDING_PLAN_GRAIN_NOT_ENOUGH', 'MANUAL_FEEDING_GRAIN_NOT_ENOUGH'].includes(eventType),
      });
    }
  }
  return records.sort((a, b) => (b.recordedAtMs ?? -Infinity) - (a.recordedAtMs ?? -Infinity));
}

/** Dependency injection is only for local tests. Runtime credentials stay on the server. */
export function createPetlibroClient({ fetchImpl = globalThis.fetch, env = process.env, now = Date.now,
  timeoutMs = 8000, tokenTtlMs = 20 * 60 * 1000, deviceTtlMs = 30 * 1000, historyTtlMs = 30 * 1000,
  sessionCache = createSessionCache({ provider: 'petlibro', env, now }) } = {}) {
  let session = null;
  let pendingLogin = null;
  let deviceCache = null;
  let pendingDevices = null;
  const historyCache = new Map();

  function config() {
    const email = env.PETLIBRO_EMAIL?.trim();
    const password = env.PETLIBRO_PASSWORD;
    if (!email || !password) throw new PetlibroError('NOT_CONFIGURED', 'PETLIBRO credentials are not configured.', 503);
    if (!env.PETLIBRO_APP_SN) throw new PetlibroError('NOT_CONFIGURED', 'PETLIBRO protocol configuration is not configured.', 503);
    const signature = createHash('sha256').update(`${email}\0${password}`).digest('hex');
    return { email, password, signature };
  }

  async function post(path, body, token, { control = false, method = 'POST', deadline = Infinity } = {}) {
    if (control ? !CONTROL_PATHS.has(path) : path !== '/member/auth/login' && !READ_PATHS.has(path)) throw new PetlibroError('ENDPOINT_NOT_ALLOWED', 'This PETLIBRO endpoint is not approved.', 400);
    if (method !== 'POST' && !(method === 'GET' && !control && path === '/device/device/getDefaultMatrix')) throw new PetlibroError('METHOD_NOT_ALLOWED', 'This PETLIBRO request method is not approved.', 400);
    if (path === '/device/device/getDefaultMatrix' && method !== 'GET') throw new PetlibroError('METHOD_NOT_ALLOWED', 'The display configuration requires its verified GET endpoint.', 400);
    const remaining = deadline - now();
    if (remaining <= 0) throw new PetlibroError('TIMEOUT', 'The PETLIBRO request deadline was reached.', 504);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(timeoutMs, remaining));
    timer.unref?.();
    try {
      const query = method === 'GET' ? `?${new URLSearchParams(body)}` : '';
      const response = await fetchImpl(`${BASE_URL}${path}${query}`, {
        method, redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', source: 'ANDROID', language: 'EN', timezone: TIMEZONE,
          version: '1.3.45', ...(token ? { token } : {}) },
        ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
      });
      if (response.status === 401 || response.status === 403) {
        throw new PetlibroError('AUTH_FAILED', 'PETLIBRO authentication failed.');
      }
      if (!response.ok) throw new PetlibroError('UPSTREAM_HTTP', 'PETLIBRO returned an unsuccessful HTTP response.');
      let json;
      try { json = await response.json(); } catch { throw new PetlibroError('INVALID_RESPONSE', 'PETLIBRO returned a response that was not valid JSON.'); }
      if (!isObject(json) || !Object.hasOwn(json, 'code')) throw new PetlibroError('INVALID_RESPONSE', 'PETLIBRO returned an unexpected response envelope.');
      if (json.code !== 0) {
        if (AUTH_CODES.has(json.code)) throw new PetlibroError('AUTH_FAILED', 'PETLIBRO authentication failed.', 502, json.code);
        throw new PetlibroError('UPSTREAM_ERROR', 'PETLIBRO could not complete the request.', 502, json.code);
      }
      if (!Object.hasOwn(json, 'data') && control) return null;
      if (!Object.hasOwn(json, 'data')) throw new PetlibroError('INVALID_RESPONSE', 'PETLIBRO response omitted its data.');
      return json.data;
    } catch (error) {
      if (error instanceof PetlibroError) throw error;
      if (controller.signal.aborted) throw new PetlibroError('TIMEOUT', 'PETLIBRO did not respond within the request timeout.', 504);
      throw new PetlibroError('NETWORK_ERROR', 'The PETLIBRO request could not be completed.');
    } finally { clearTimeout(timer); }
  }

  function adopt(value, signature) {
    if (session?.token !== value.token || session?.signature !== signature) {
      deviceCache = null; historyCache.clear();
    }
    session = { ...value, signature };
    return session;
  }

  async function getSession({ excludeToken, deadline = Infinity } = {}) {
    const settings = config();
    const cached = await sessionCache.load(settings.signature, { excludeToken });
    if (cached) return adopt(cached, settings.signature);
    if (pendingLogin?.signature === settings.signature) return pendingLogin.promise;
    const promise = (async () => {
      const data = await post('/member/auth/login', {
        appId: 1, appSn: env.PETLIBRO_APP_SN, country: 'US', email: settings.email,
        password: createHash('md5').update(settings.password).digest('hex'),
        phoneBrand: '', phoneSystemVersion: '', timezone: TIMEZONE, thirdId: null, type: null,
      }, undefined, { deadline });
      if (!isObject(data) || typeof data.token !== 'string' || !data.token) throw new PetlibroError('AUTH_FAILED', 'PETLIBRO did not return an authenticated session.');
      const current = adopt({ token: data.token, issuedAt: now(), expiresAt: now() + tokenTtlMs }, settings.signature);
      await sessionCache.save(settings.signature, current);
      return current;
    })();
    pendingLogin = { signature: settings.signature, promise };
    try { return await promise; } finally { if (pendingLogin?.promise === promise) pendingLogin = null; }
  }

  async function invalidate(current) {
    await sessionCache.invalidate(current.signature, current.token);
    if (session?.token === current.token) {
      session = null; deviceCache = null; historyCache.clear();
    }
  }

  async function read(path, body, current, options = {}) {
    // Pick up a newer shared token before the first attempt, including writes.
    const active = await getSession({ deadline: options.deadline });
    if (options.control && now() > options.dispatchDeadline) throw new PetlibroError('CONTROL_PREFLIGHT_TIMEOUT', 'The feeder checks took too long. Refresh its status before trying again.', 504);
    try { return await post(path, body, active.token, options); }
    catch (error) {
      if (error.code !== 'AUTH_FAILED') throw error;
      await invalidate(active);
      if (options.control || !READ_PATHS.has(path)) throw error;
      // Only allowlisted reads may recover once. Login and physical/settings
      // writes are never replayed, even if the server rejected their token.
      const recovered = await getSession({ excludeToken: active.token, deadline: options.deadline });
      try { return await post(path, body, recovered.token, options); }
      catch (retryError) {
        if (retryError.code === 'AUTH_FAILED') await invalidate(recovered);
        throw retryError;
      }
    }
  }

  async function listDevices(fresh = false, options = {}) {
    const current = await getSession({ deadline: options.deadline });
    if (!fresh && deviceCache?.token === current.token && deviceCache.expiresAt > now()) return { current, devices: deviceCache.devices };
    if (!fresh && pendingDevices?.token === current.token) return pendingDevices.promise;
    const promise = (async () => {
      const devices = await read('/device/device/list', {}, current, options);
      if (!Array.isArray(devices) || !devices.every(isObject)) throw new PetlibroError('INVALID_RESPONSE', 'PETLIBRO returned an unexpected device list.');
      const effective = session?.signature === current.signature ? session : current;
      deviceCache = { devices, token: effective.token, expiresAt: now() + deviceTtlMs };
      return { current: effective, devices };
    })();
    pendingDevices = { token: current.token, promise };
    try { return await promise; } finally { if (pendingDevices?.promise === promise) pendingDevices = null; }
  }

  async function selected(index, fresh = false, options = {}) {
    const result = await listDevices(fresh, options);
    if (!Number.isInteger(index) || index < 0 || index >= result.devices.length) throw new PetlibroError('DEVICE_NOT_FOUND', 'The selected feeder was not found.', 404);
    const device = result.devices[index];
    if (typeof device.deviceSn !== 'string' || !device.deviceSn) throw new PetlibroError('INVALID_RESPONSE', 'The selected feeder has no usable serial number.');
    return { ...result, device, serial: device.deviceSn };
  }

  function base(devices) {
    return { authenticated: true, readOnly: true, deviceCount: devices.length, count: devices.length, checkedAt: new Date(now()).toISOString() };
  }

  async function getSummary() {
    const { devices } = await listDevices();
    return { ...base(devices), devices: devices.map(summarizeDevice) };
  }

  async function getPlans(index = 0) {
    const { current, devices, device, serial } = await selected(index);
    const body = { id: serial, deviceSn: serial };
    const paths = ['/device/feedingPlan/list', '/device/feedingPlan/todayNew', '/device/device/baseInfo', '/device/device/realInfo', '/device/data/grainStatus'];
    const results = await Promise.allSettled(paths.map(path => read(path, body, current)));
    for (const result of results) if (result.status === 'rejected' && result.reason?.code === 'AUTH_FAILED') throw result.reason;
    if (results[0].status !== 'fulfilled') throw results[0].reason;
    const plans = normalizePlans(results[0].value);
    const objectAt = index => results[index].status === 'fulfilled' && isObject(results[index].value) ? results[index].value : {};
    const today = objectAt(1), basic = objectAt(2), real = objectAt(3), grain = objectAt(4);
    const merged = { ...device, ...basic, ...real };
    const timezones = [...new Set(plans.map(plan => plan.timezone).filter(Boolean))];
    const timezone = timezones.length === 1 ? timezones[0] : str(merged.timezone ?? merged.timeZone);
    const warnings = results.flatMap((result, i) => result.status === 'rejected' ? [`Supplemental ${paths[i].split('/').at(-1)} data unavailable.`] : []);
    if (plans.some(plan => !plan.repeatDays?.length)) warnings.push('Some plans have empty or unknown repeat days; daily recurrence is not assumed.');
    if (!timezone) warnings.push('Device timezone was not returned.');
    if (timezones.length > 1) warnings.push('Returned plans use more than one timezone.');
    return { ...base(devices), device: { ...summarizeDevice(merged, index), timezone }, timezone, timezones,
      planCount: plans.length, plans, today: { allSkipped: bool(today.allSkipped) },
      status: { online: bool(real.online ?? basic.online ?? device.online), batteryState: str(real.batteryState),
        runningState: str(real.runningState), feedingPlanEnabled: bool(real.enableFeedingPlan ?? basic.enableFeedingPlan ?? device.enableFeedingPlan),
        todayFeedingTimes: num(grain.todayFeedingTimes), todayFeedingQuantity: num(grain.todayFeedingQuantity),
        unitType: num(real.unitType), todayEatingTimes: num(grain.todayEatingTimes), todayEatingSeconds: num(grain.petEatingTime) },
      timeNote: 'executionTime is the device schedule clock. Preserve it alongside plan timezone; device wall-clock history may differ from DST-aware conversion.',
      warnings };
  }

  async function getHistory(index = 0, offset = 0) {
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new PetlibroError('INVALID_OFFSET', 'Offset must be a non-negative integer up to 100000.', 400);
    const { current, devices, device, serial } = await selected(index);
    let snapshot = historyCache.get(serial);
    if (!snapshot || snapshot.token !== current.token || snapshot.expiresAt <= now()) {
      const endTime = now(), startTime = endTime - 24 * 60 * 60 * 1000;
      const data = await read('/device/workRecord/list', { deviceSn: serial, startTime, endTime, size: 1000 }, current);
      const allRecords = normalizeHistory(data);
      const records = allRecords.filter(record => record.recordedAtMs === null || (record.recordedAtMs >= startTime && record.recordedAtMs <= endTime));
      snapshot = { token: current.token, expiresAt: now() + historyTtlMs, records, startTime, endTime,
        returnedCount: allRecords.length, outsideRangeCount: allRecords.length - records.length };
      historyCache.set(serial, snapshot);
    }
    const { records, startTime, endTime } = snapshot;
    const timestamps = records.map(record => record.recordedAtMs).filter(value => value !== null);
    const totals = { dispensedPortions: 0, dispenseEvents: 0, eatingVisits: 0, eatingSeconds: 0,
      dispenseEventsMissingAmount: 0, eatingVisitsMissingDuration: 0 };
    for (const record of records) {
      if (record.kind === 'dispense') { totals.dispenseEvents++; totals.dispensedPortions += record.actualPortions ?? 0;
        if (record.actualPortions === null) totals.dispenseEventsMissingAmount++; }
      if (record.kind === 'eating_visit') { totals.eatingVisits++; totals.eatingSeconds += record.eatingDurationSeconds ?? 0;
        if (record.eatingDurationSeconds === null) totals.eatingVisitsMissingDuration++; }
    }
    const warnings = [];
    if (snapshot.returnedCount >= 1000) warnings.push('The response reached or exceeded the requested size; additional events may be omitted.');
    if (snapshot.outsideRangeCount) warnings.push(`${snapshot.outsideRangeCount} returned records outside the requested time window were excluded.`);
    if (timestamps.length !== records.length) warnings.push('Some records have no numeric timestamp and cannot be verified against the time window.');
    const hasMore = offset + 5 < records.length;
    return { ...base(devices), device: summarizeDevice(device, index), timezone: str(device.timezone ?? device.timeZone),
      requestedRange: { start: new Date(startTime).toISOString(), end: new Date(endTime).toISOString() },
      observedRange: { start: timestamps.length ? new Date(Math.min(...timestamps)).toISOString() : null,
        end: timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : null },
      recordCount: records.length, offset, pageSize: 5, hasMore, nextOffset: hasMore ? offset + 5 : null,
      records: records.slice(offset, offset + 5), totals,
      completeness: { guaranteed: false, requestedSize: 1000,
        note: 'Vendor history is bounded and its pagination contract is undocumented. Totals describe only returned records; absence of events is not proof of no feeding.' },
      consumptionNote: 'Dispensed portions and RFID visit duration do not measure grams eaten. Local time strings are preserved separately from UTC timestamps.', warnings };
  }

  // This is deliberately not exposed by api/check.mjs. It shares only closures,
  // never credentials or tokens, with the server-side control module.
  async function getControlContext(index) {
    const startedAt = now(), deadline = startedAt + 50_000;
    const { current, device, serial } = await selected(index, true, { deadline });
    return { device, serial,
      read: (path, body, options = {}) => read(path, body, current, { method: options.method ?? 'POST', deadline }),
      write: async (path, body) => {
        if (now() - startedAt > 35_000) throw new PetlibroError('CONTROL_PREFLIGHT_TIMEOUT', 'The feeder checks took too long. Refresh its status before trying again.', 504);
        try { return await read(path, body, current, { control: true, deadline, dispatchDeadline: startedAt + 35_000 }); }
        finally { deviceCache = null; historyCache.delete(serial); }
      },
    };
  }

  return { getSummary, getPlans, getHistory, getControlContext };
}

export const petlibro = createPetlibroClient();
