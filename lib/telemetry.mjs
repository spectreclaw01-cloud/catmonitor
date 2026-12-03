import { createHash } from 'node:crypto';
import { createAirpetClient, items } from './airpet.mjs';
import { createPetlibroClient, normalizePlans, normalizeHistory } from './petlibro.mjs';
import { createSessionCache } from './session-cache.mjs';

// Uses existing authenticated, allowlisted data reads only. No IM session,
// physical command, configuration change, or vendor reminder reset is made.
const DAY = 86400000;
const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const boolean = value => typeof value === 'boolean' ? value : null;
const string = value => typeof value === 'string' ? value.slice(0, 160) : null;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
export const telemetryDeviceRef = (provider, serial) => hash(`${provider}:${serial}`);
export const telemetryCatRef = id => hash(`airpet:cat:${id}`);
const caches = { petlibro: createSessionCache({ provider: 'petlibro' }), airpet: createSessionCache({ provider: 'airpet' }) };
function date(value) {
  const ms = typeof value === 'number' && Number.isFinite(value) ? (value > 1e12 ? value : value > 1e9 ? value * 1000 : NaN)
    : typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && Math.abs(ms) < 8.64e15 ? new Date(ms).toISOString() : null;
}
function timedFetch(deadline) {
  return (url, init = {}) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Object.assign(new Error('Telemetry deadline reached.'), { code: 'TIMEOUT' });
    return fetch(url, { ...init, signal: AbortSignal.any([AbortSignal.timeout(remaining), ...(init.signal ? [init.signal] : [])]) });
  };
}
function within(promise, deadline) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('Telemetry deadline reached.'), { code: 'TIMEOUT' })), Math.max(1, deadline - Date.now())); })])
    .finally(() => clearTimeout(timer));
}
function event(provider, deviceRef, type, at, key, values, catRef) {
  return { id: hash(`${provider}:event:${deviceRef}:${type}:${key}`), provider, deviceRef, type, at, source: 'vendor', values,
    ...(catRef ? { catRef } : {}) };
}
function observation(provider, deviceRef, type, at, values) {
  return { id: hash(`${provider}:observation:${deviceRef}:${type}:${at}`), provider, deviceRef, type, at, values };
}
function historyCoverage(provider, deviceRef, source, from, to, count, limit) {
  return { id: hash(`${provider}:${deviceRef}:${source}:${from}:${to}`), provider, deviceRef, source, from, to,
    returnedCount: count, requestedLimit: limit, saturated: count >= limit, complete: false };
}
function failure(result, provider, deviceRef, operation, error) {
  result.errors.push({ provider, ...(deviceRef ? { deviceRef } : {}), operation,
    code: error?.code === 'TIMEOUT' ? 'TIMEOUT' : 'DATA_UNAVAILABLE', message: `${operation} data could not be refreshed.` });
}

export function normalizePetlibroTelemetry({ device, serial, index, real = {}, basic = {}, plans, history, at, from }) {
  real = record(real) ? real : {}; basic = record(basic) ? basic : {};
  const ref = telemetryDeviceRef('petlibro', serial), events = [], observations = [], coverage = [];
  const normalized = { ref, provider: 'petlibro', index, name: string(device.deviceName ?? device.name),
    model: string(device.productIdentifier ?? device.productModel ?? device.model),
    online: boolean(real.online) ?? boolean(basic.online) ?? boolean(device.online),
    timezone: string(real.timezone ?? basic.timezone ?? device.timezone ?? device.timeZone),
    feedingPlanEnabled: boolean(real.enableFeedingPlan) ?? boolean(basic.enableFeedingPlan) ?? boolean(device.enableFeedingPlan), observedAt: at };
  // Explicit surplusGrain=false means low; an absent field is unknown.
  observations.push(observation('petlibro', ref, 'food_supply', at, { low: typeof real.surplusGrain === 'boolean' ? !real.surplusGrain : null, levelKind: 'binary' }));
  const days = finite(real.remainingDesiccantDays) ?? finite(basic.remainingDesiccantDays) ?? finite(device.remainingDesiccantDays);
  if (days !== null) observations.push(observation('petlibro', ref, 'desiccant_status', at, { remainingDays: days, expired: days <= 0 }));
  const feedingPlans = Array.isArray(plans) ? normalizePlans(plans).map((plan, i) => ({ ...plan,
    id: hash(`petlibro:plan:${ref}:${plan.id ?? `${i}:${plan.executionTime}`}`), deviceRef: ref, provider: 'petlibro' })) : [];
  if (Array.isArray(history)) {
    const rows = normalizeHistory(history);
    for (const row of rows) {
      const when = date(row.recordedAtMs);
      if (!when || Date.parse(when) < Date.parse(from) || Date.parse(when) > Date.parse(at)) continue;
      const key = row.id ?? `${row.recordedAtMs}:${row.type}:${row.eventType}:${row.actualPortions}:${row.expectedPortions}`;
      if (row.kind === 'dispense') events.push(event('petlibro', ref, 'food_dispensed', when, key,
        { portions: row.actualPortions, dispensingSource: row.dispensingSource }));
      if (row.kind === 'eating_visit') events.push(event('petlibro', ref, 'eating_visit', when, key,
        { durationSeconds: row.eatingDurationSeconds, vendorPetName: row.petName }));
      if (row.lowFoodWarning) events.push(event('petlibro', ref, 'food_low_alert', when, key, { active: true }));
    }
    coverage.push(historyCoverage('petlibro', ref, 'food_history', from, at, rows.length, 1000));
  }
  return { device: normalized, events, observations, feedingPlans, coverage, plansAvailable: Array.isArray(plans) };
}

export function normalizeAirpetTelemetry({ device, serial, index, config = {}, online = {}, useTimes = {}, deodorant = {}, records, at, from }) {
  config = record(config) ? config : {}; online = record(online) ? online : {};
  useTimes = record(useTimes) ? useTimes : {}; deodorant = record(deodorant) ? deodorant : {};
  const ref = telemetryDeviceRef('airpet', serial), events = [], observations = [], coverage = [];
  const normalized = { ref, provider: 'airpet', index, name: string(device.deviceName ?? device.name),
    model: string(device.model ?? device.productModel ?? device.productName), online: boolean(online.online),
    timezone: string(config.gmtTimeZone), observedAt: at };
  if (finite(useTimes.boxUseTimes) !== null) observations.push(observation('airpet', ref, 'waste_usage', at, {
    count: finite(useTimes.boxUseTimes), warningCount: finite(useTimes.boxFullAlert), maxCount: finite(useTimes.boxFullMax),
    vendorPercentage: finite(useTimes.percentage), resetAt: date(useTimes.boxUseTimesResetTime), measuredFillLevel: false }));
  if (finite(deodorant.remainingDays) !== null) observations.push(observation('airpet', ref, 'deodorant_status', at, {
    remainingDays: finite(deodorant.remainingDays), expired: boolean(deodorant.expired), resetAt: date(deodorant.startTime) }));
  if (Array.isArray(records)) {
    for (const row of records) {
      const when = date(row.eventTime);
      if (!when || Date.parse(when) > Date.parse(at)) continue;
      const assigned = row.confirmed === 1 && ((typeof row.catInfoId === 'number' && row.catInfoId > 0) || (typeof row.catInfoId === 'string' && /^[1-9]\d*$/.test(row.catInfoId)));
      const knownVisit = row.eventType === 3 && row.confirmed === 1;
      const key = row.recordId ?? `${row.eventTime}:${row.eventType}:${row.costTime}:${row.weight}:${row.catInfoId}`;
      events.push(event('airpet', ref, knownVisit ? 'litter_visit' : 'litter_observation', when, key,
        { vendorEventType: finite(row.eventType), durationSeconds: finite(row.costTime), weight: { value: finite(row.weight), unit: null },
          assigned, eliminationType: null }, assigned ? telemetryCatRef(row.catInfoId) : null));
    }
    const times = records.map(row => date(row.eventTime)).filter(Boolean).sort();
    coverage.push(historyCoverage('airpet', ref, 'litter_history', times[0] ?? at, at, records.length, 50));
  }
  return { device: normalized, events, observations, coverage };
}

/** A vendor profile value remains a reference until its unit is confirmed. */
export function normalizeAirpetCatProfile(cat, at) {
  if(!record(cat)||cat.catInfoId===null||cat.catInfoId===undefined||!String(cat.catInfoId))return null;
  const when=date(cat.lastWeigthTimestamp),observed=Date.parse(at);
  const reportedAt=when&&Number.isFinite(observed)&&Date.parse(when)<=observed?when:null;
  return {ref:telemetryCatRef(cat.catInfoId),provider:'airpet',name:string(cat.nickname??cat.catNickname),
    profileWeight:{value:finite(cat.weight),unit:null,source:'airpet_profile',status:'unit_unconfirmed',reportedAt},
    profileWeightKg:null,observedAt:at};
}

export async function collectTelemetry({ now = Date.now(), budgetMs = 40000, clients, maxDevices = 8 } = {}) {
  const at = new Date(now).toISOString(), from = new Date(now - DAY).toISOString();
  const deadline = Date.now() + Math.floor(Math.min(40000, Math.max(1000, budgetMs)));
  const fetcher = timedFetch(deadline);
  const petlibro = clients?.petlibro ?? createPetlibroClient({ fetchImpl: fetcher, sessionCache: caches.petlibro });
  const airpet = clients?.airpet ?? createAirpetClient({ fetcher, sessionCache: caches.airpet });
  const result = { version: 1, collectedAt: at, devices: [], events: [], observations: [], feedingPlans: [], feedingPlanDevices: [], cats: [], coverage: [], providerStatus: {}, errors: [] };
  const append = data => { result.devices.push(data.device); result.events.push(...data.events); result.observations.push(...data.observations);
    result.coverage.push(...data.coverage); if (data.feedingPlans) result.feedingPlans.push(...data.feedingPlans);
    if (data.plansAvailable) result.feedingPlanDevices.push(data.device.ref); };
  const readParts = async (provider, ref, operations) => {
    const names = Object.keys(operations), reads = await Promise.allSettled(names.map(name => within(Promise.resolve().then(operations[name]), deadline)));
    return Object.fromEntries(reads.map((read, i) => {
      if (read.status === 'fulfilled') return [names[i], read.value];
      failure(result, provider, ref, names[i], read.reason); return [names[i], undefined];
    }));
  };
  await Promise.allSettled([
    (async () => {
      try {
        const summary = await within(petlibro.getSummary(), deadline);
        const devices = Array.isArray(summary.devices) ? summary.devices.slice(0, maxDevices) : [];
        await Promise.allSettled(devices.map(async (_device, index) => {
          let ref;
          try {
            const context = await within(petlibro.getControlContext(index), deadline);
            ref = telemetryDeviceRef('petlibro', context.serial);
            const body = { id: context.serial, deviceSn: context.serial };
            const values = await readParts('petlibro', ref, {
              real: () => context.read('/device/device/realInfo', body), basic: () => context.read('/device/device/baseInfo', body),
              plans: () => context.read('/device/feedingPlan/list', body),
              history: () => context.read('/device/workRecord/list', { deviceSn: context.serial, startTime: now - DAY, endTime: now, size: 1000 })
            });
            append(normalizePetlibroTelemetry({ device: context.device, serial: context.serial, index, ...values, at, from }));
          } catch (error) { failure(result, 'petlibro', ref, 'Feeder telemetry', error); }
        }));
        result.providerStatus.petlibro = { available: true, checkedAt: at,
          inventoryComplete: summary.devices.length <= maxDevices && result.devices.filter(device => device.provider === 'petlibro').length === devices.length };
      } catch (error) { result.providerStatus.petlibro = { available: false, checkedAt: at }; failure(result, 'petlibro', null, 'Feeder connection', error); }
    })(),
    (async () => {
      try {
        const auth = await within(airpet.getSession({ fetcher }), deadline);
        if (!auth.authenticated) throw new Error('AIRPET not connected.');
        const read = async (path, options = {}) => {
          const response = await within(airpet.request(path, { ...options, token: auth.token, fetcher }), deadline);
          if (response.status < 200 || response.status >= 300 || (response.code != null && Number(response.code) !== 0)) throw new Error('AIRPET data unavailable.');
          return response.data;
        };
        const devices = items(await read('/user-service-rest/v2/robot/common/device/list')).slice(0, maxDevices);
        await Promise.allSettled([
          ...devices.map(async (device, index) => {
            if (typeof device.serialNumber !== 'string' || !device.serialNumber) return;
            const serial = device.serialNumber, ref = telemetryDeviceRef('airpet', serial), sn = encodeURIComponent(serial);
            try {
              const values = await readParts('airpet', ref, {
                config: () => read(`/catbox-server/box/config/allConfig?serialNumber=${sn}`),
                online: () => read(`/v1/ubtechinc-im-manager/im/online/device/?sn=${sn}`),
                useTimes: () => read(`/catbox-server/box/config/box-use-times/?serialNumber=${sn}`),
                deodorant: () => read(`/catbox-server/app/deodorant-block/status?serialNumber=${sn}`),
                records: () => read('/catbox-server/web/box/record/new', { method: 'POST', body: { serialNumber: serial, eventTime: '0', messageType: 0, size: 50 } })
              });
              append(normalizeAirpetTelemetry({ device, serial, index, ...values, records: values.records === undefined ? undefined : items(values.records), at, from }));
            } catch (error) { failure(result, 'airpet', ref, 'Litter-box telemetry', error); }
          }),
          (async () => { try {
            for (const cat of items(await read('/catbox-server/web/cat/info'))) {
              const profile=normalizeAirpetCatProfile(cat,at);
              if(profile)result.cats.push(profile);
            }
          } catch (error) { failure(result, 'airpet', null, 'Cat profiles', error); } })()
        ]);
        result.providerStatus.airpet = { available: true, checkedAt: at,
          inventoryComplete: result.devices.filter(device => device.provider === 'airpet').length === devices.length && devices.length < maxDevices };
      } catch (error) { result.providerStatus.airpet = { available: false, checkedAt: at }; failure(result, 'airpet', null, 'Litter-box connection', error); }
    })()
  ]);
  // Vendor pages may overlap. Stable IDs preserve exactly one normalized event.
  result.events = [...new Map(result.events.map(row => [row.id, row])).values()];
  result.cats = [...new Map(result.cats.map(row => [row.ref, row])).values()];
  return result;
}
