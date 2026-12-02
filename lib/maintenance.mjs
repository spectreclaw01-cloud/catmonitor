// Pure maintenance estimates. No network, credentials, device writes, or email.
export const MAINTENANCE_TYPES = Object.freeze(['food_refill', 'waste_empty', 'feeder_clean', 'litter_clean', 'litter_change', 'deodorant_replace', 'desiccant_replace']);
const DAY = 86400000, HOUR = 3600000;
const LABELS = { food_refill: 'Refill food', waste_empty: 'Empty waste drawer', feeder_clean: 'Clean feeder and bowl',
  litter_clean: 'Clean litter box', litter_change: 'Change litter', deodorant_replace: 'Replace deodorant block', desiccant_replace: 'Replace desiccant' };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const number = value => typeof value === 'number' && Number.isFinite(value);
const positive = value => number(value) && value > 0;
const nonnegative = value => number(value) && value >= 0;
const epoch = value => typeof value === 'number' && Number.isFinite(value) ? value
  : typeof value === 'string' && value ? Date.parse(value) : NaN;
const iso = value => Number.isFinite(value) && Math.abs(value) < 8.64e15 ? new Date(value).toISOString() : null;
const median = values => { const sorted = [...values].sort((a, b) => a - b); const at = Math.floor(sorted.length / 2); return sorted.length % 2 ? sorted[at] : (sorted[at - 1] + sorted[at]) / 2; };
const refValid = value => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);
const text = value => typeof value === 'string' ? value.slice(0, 240) : null;
const ordered = rows => [...rows].sort((a, b) => epoch(a.at) - epoch(b.at) || String(a.id).localeCompare(String(b.id)));

export function normalizeMaintenanceEvents(events = []) {
  const result = new Map();
  for (const raw of Array.isArray(events) ? events : []) {
    if (!object(raw) || !MAINTENANCE_TYPES.includes(raw.type) || !refValid(raw.deviceRef)
      || typeof raw.id !== 'string' || !raw.id || raw.id.length > 128 || !iso(epoch(raw.at))) continue;
    const details = {};
    if (object(raw.details)) {
      for (const key of ['remainingGrams', 'addedGrams']) if (nonnegative(raw.details[key])) details[key] = raw.details[key];
      for (const key of ['filledToCapacity', 'wasLow', 'wasFull']) if (typeof raw.details[key] === 'boolean') details[key] = raw.details[key];
    }
    result.set(raw.id, { id: raw.id, deviceRef: raw.deviceRef, type: raw.type, at: iso(epoch(raw.at)), source: 'owner', details });
  }
  return ordered([...result.values()]);
}

function boundedRows(before, after, { now, retentionDays, max, field = 'at' }) {
  const rows = new Map(), cutoff = now - retentionDays * DAY;
  for (const row of [...(Array.isArray(before) ? before : []), ...(Array.isArray(after) ? after : [])]) {
    const at = epoch(row?.[field]);
    if (typeof row?.id !== 'string' || !row.id || !Number.isFinite(at) || at < cutoff || at > now + 5 * 60000) continue;
    rows.set(row.id, row);
  }
  return [...rows.values()].sort((a, b) => epoch(a[field]) - epoch(b[field])).slice(-max);
}
export function mergeTelemetry(previous = {}, next = {}, { maxEvents = 5000, maxObservations = 2000, retentionDays = 180 } = {}) {
  const now = epoch(next.collectedAt) || Date.now();
  const cycleAnchors = { ...previous.cycleAnchors };
  // Preserve cycle identity after raw observations roll out of the bounded
  // history. A new poll must not create a new maintenance/email cycle.
  for (const row of ordered([...(previous.observations ?? []), ...(next.observations ?? [])])) {
    if (!refValid(row.deviceRef) || !['waste_usage', 'deodorant_status', 'desiccant_status'].includes(row.type) || epoch(row.at) > now) continue;
    const value = row.type === 'waste_usage' ? row.values?.count : row.values?.remainingDays;
    if (!number(value)) continue;
    const key = `${row.deviceRef}:${row.type}`, prior = cycleAnchors[key];
    if (prior && epoch(row.at) <= epoch(prior.lastAt)) continue;
    const reset = prior && (row.type === 'waste_usage' ? value < prior.lastValue
      || (row.values.resetAt && row.values.resetAt !== prior.resetAt) : value > prior.lastValue + 1);
    const anchor = !prior || reset ? { key: `${row.type === 'waste_usage' ? 'counter' : 'reminder'}:${row.id}`,
      startedAt: row.at, resetObserved: Boolean(reset), physicalMaintenanceConfirmed: false } : { ...prior };
    Object.assign(anchor, { lastAt: row.at, lastValue: value, resetAt: row.values?.resetAt ?? null });
    if (row.type !== 'waste_usage') anchor.earliestDueAt = iso(Math.min(epoch(anchor.earliestDueAt) || Infinity, epoch(row.at) + Math.max(0, value) * DAY));
    cycleAnchors[key] = anchor;
  }
  const successfulProviders = Object.entries(next.providerStatus ?? {}).filter(([, status]) => status?.available === true && status.inventoryComplete === true).map(([provider]) => provider);
  const devices = new Map((previous.devices ?? []).filter(device => !successfulProviders.includes(device.provider)).map(device => [device.ref, device]));
  for (const device of next.devices ?? []) if (refValid(device.ref)) devices.set(device.ref, device);
  const replacedPlans = new Set(next.feedingPlanDevices ?? [...new Set((next.feedingPlans ?? []).map(plan => plan.deviceRef))]);
  const feedingPlans = [...(previous.feedingPlans ?? []).filter(plan => !replacedPlans.has(plan.deviceRef)), ...(next.feedingPlans ?? [])];
  const cats = new Map((previous.cats ?? []).map(cat => [cat.ref, cat]));
  for (const cat of next.cats ?? []) if (refValid(cat.ref)) cats.set(cat.ref, cat);
  return { version: 1, collectedAt: iso(now), devices: [...devices.values()], cats: [...cats.values()], feedingPlans,
    feedingPlanDevices: [...new Set([...(previous.feedingPlanDevices ?? []), ...replacedPlans])],
    events: boundedRows(previous.events, next.events, { now, retentionDays, max: maxEvents }),
    observations: boundedRows(previous.observations, next.observations, { now, retentionDays, max: maxObservations }),
    coverage: boundedRows(previous.coverage, next.coverage, { now, retentionDays, max: 1000, field: 'to' }),
    cycleAnchors, providerStatus: { ...previous.providerStatus, ...next.providerStatus }, errors: next.errors ?? [] };
}

function baseCard(device, type, logs) {
  const last = logs.at(-1);
  return { id: `${device.ref}:${type}`, provider: device.provider, deviceRef: device.ref, type, label: LABELS[type],
    status: 'learning', dueAt: null, remindAt: null, lastCompletedAt: last?.at ?? null,
    cycleKey: last ? `owner:${last.id}` : `initial:${device.ref}:${type}`,
    confidence: { level: 'none', reason: 'A baseline or sufficient history is not available.' }, basis: [], estimate: {},
    learning: { state: 'needs_baseline', needed: [] }, summary: 'Record a baseline to start this estimate.' };
}
function predict(card, due, cfg, now, { level = 'low', reason, basis = [], estimate = {}, anchor, cycleKey } = {}) {
  if (!Number.isFinite(due) || !iso(due)) return;
  const leadHours = nonnegative(cfg.leadHours) ? cfg.leadHours : 24;
  const remind = Math.max(Number.isFinite(anchor) ? anchor : -Infinity, due - leadHours * HOUR);
  card.dueAt = iso(due); card.remindAt = iso(remind);
  card.status = now >= due ? 'due' : now >= remind ? 'soon' : 'scheduled';
  card.confidence = { level, reason: reason || 'An estimate based on the available records.' };
  card.basis.push(...basis); card.estimate = { ...card.estimate, ...estimate, leadHours };
  card.learning = { state: level === 'medium' ? 'established' : 'learning', needed: [] };
  card.summary = card.status === 'due' ? 'The maintenance estimate is due.' : 'A reminder is scheduled before the estimated due time.';
  if (cycleKey) card.cycleKey = cycleKey;
}
function adoptEarlier(card, other) {
  if (other.dueAt && (!card.dueAt || epoch(other.dueAt) < epoch(card.dueAt))) Object.assign(card, other, { basis: [...card.basis, ...other.basis] });
}
function intervalCard(device, type, logs, cfg, now) {
  const card = baseCard(device, type, logs), last = logs.at(-1);
  const intervals = logs.slice(1).map((event, i) => (epoch(event.at) - epoch(logs[i].at)) / DAY).filter(days => days > 0);
  const explicit = positive(cfg.intervalDays), interval = explicit ? cfg.intervalDays : intervals.length >= 2 ? median(intervals) : null;
  if (last && interval) {
    const variability = intervals.length >= 2 ? median(intervals.map(days => Math.abs(days - median(intervals)))) / median(intervals) : null;
    predict(card, epoch(last.at) + interval * DAY, cfg, now, { anchor: epoch(last.at),
      level: !explicit && intervals.length >= 3 && variability <= 0.25 ? 'medium' : 'low',
      reason: explicit ? 'Owner-entered maintenance interval.' : 'Your recorded maintenance cadence; this is not a measured condition.',
      basis: [explicit ? `Owner-selected interval: ${interval} days.` : `Median of ${intervals.length} completed maintenance intervals: ${Number(interval.toFixed(2))} days.`],
      estimate: { intervalDays: interval, completedIntervals: intervals.length,
        observedIntervalRangeDays: intervals.length ? [Math.min(...intervals), Math.max(...intervals)] : null } });
  } else {
    card.learning.needed = [!last ? 'Log when this maintenance was last completed.' : 'Set an interval or record at least two completed intervals.'];
    card.summary = card.learning.needed[0];
  }
  return card;
}
function observationRows(telemetry, deviceRef, type, now) {
  return ordered((telemetry.observations ?? []).filter(row => row.deviceRef === deviceRef && row.type === type && epoch(row.at) <= now));
}
function warningTimes(telemetry, ref, type, logs, now) {
  const eventType = type === 'food_refill' ? 'food_low_alert' : 'waste_full_alert';
  const times = (telemetry.events ?? []).filter(event => event.deviceRef === ref && event.type === eventType && epoch(event.at) <= now).map(event => epoch(event.at));
  for (const row of telemetry.observations ?? []) if (row.deviceRef === ref && epoch(row.at) <= now
    && ((type === 'food_refill' && row.type === 'food_supply' && row.values?.low === true)
      || (type === 'waste_empty' && row.type === 'waste_full' && row.values?.full === true))) times.push(epoch(row.at));
  for (const log of logs) if (log.details?.[type === 'food_refill' ? 'wasLow' : 'wasFull'] === true) times.push(epoch(log.at));
  return [...new Set(times.filter(Number.isFinite))].sort((a, b) => a - b);
}
function learnedWarningCard(device, type, logs, cfg, telemetry, now) {
  const card = baseCard(device, type, logs), times = warningTimes(telemetry, device.ref, type, logs, now), durations = [];
  for (let i = 0; i + 1 < logs.length; i++) {
    const start = epoch(logs[i].at), end = epoch(logs[i + 1].at), first = times.find(at => at > start && at <= end);
    if (first !== undefined) durations.push((first - start) / DAY);
  }
  if (durations.length >= 2 && logs.length) {
    const fraction = number(cfg.earlyFraction) && cfg.earlyFraction > 0 && cfg.earlyFraction < 1 ? cfg.earlyFraction : 0.8;
    const baseline = logs.at(-1), observedDays = median(durations);
    predict(card, epoch(baseline.at) + observedDays * fraction * DAY, cfg, now, { anchor: epoch(baseline.at),
      level: durations.length >= 3 ? 'medium' : 'low', reason: 'Learned from separate completed cycles that reached a recorded warning.',
      basis: [`${durations.length} completed cycles reached a recorded warning; repeated polls within one cycle count once.`,
        `Target set at ${Math.round(fraction * 100)}% of the median warning interval, before the usual warning.`],
      estimate: { observedWarningIntervalDays: observedDays, completedWarningCycles: durations.length, earlyFraction: fraction } });
  }
  return card;
}
function activeFoodWarning(telemetry, ref, last, now) {
  const observations = observationRows(telemetry, ref, 'food_supply', now).filter(row => typeof row.values?.low === 'boolean');
  const recent = observations.at(-1), completedAt = epoch(last?.at);
  if (recent && epoch(recent.at) >= now - 36 * HOUR && (!Number.isFinite(completedAt) || epoch(recent.at) > completedAt)) return recent.values.low ? recent : null;
  const events = ordered((telemetry.events ?? []).filter(event => event.deviceRef === ref && event.type === 'food_low_alert'
    && epoch(event.at) >= now - 24 * HOUR && epoch(event.at) <= now && (!Number.isFinite(completedAt) || epoch(event.at) > completedAt)));
  return events.at(-1) ?? null;
}
function foodRate(device, cfg, telemetry, now) {
  const plans = (telemetry.feedingPlans ?? []).filter(plan => plan.deviceRef === device.ref && plan.enabled === true && positive(plan.portions)
    && Array.isArray(plan.repeatDays) && plan.repeatDays.length && plan.repeatDays.every(day => Number.isInteger(day) && day >= 1 && day <= 7));
  const weekly = device.feedingPlanEnabled === false ? 0 : plans.reduce((sum, plan) => sum + plan.portions * new Set(plan.repeatDays).size, 0);
  const manual = (telemetry.events ?? []).filter(event => event.deviceRef === device.ref && event.type === 'food_dispensed'
    && event.values?.dispensingSource === 'manual' && positive(event.values?.portions) && epoch(event.at) >= now - 14 * DAY && epoch(event.at) <= now);
  const coverage = (telemetry.coverage ?? []).filter(row => row.deviceRef === device.ref && row.source === 'food_history');
  const start = Math.max(now - 14 * DAY, Math.min(...coverage.map(row => epoch(row.from)).filter(Number.isFinite)));
  const days = (now - start) / DAY;
  const manualDaily = days >= 2 && manual.length >= 3 ? manual.reduce((sum, event) => sum + event.values.portions, 0) / days : 0;
  return { dailyGrams: (weekly / 7 + manualDaily) * cfg.gramsPerPortion, weeklyPortions: weekly,
    manualDailyPortions: manualDaily, planCount: plans.length };
}
function inventory(device, cfg, logs, telemetry, now) {
  const entries = logs.map(log => ({ ...log, kind: 'refill' }));
  if (nonnegative(cfg.remainingGrams) && iso(epoch(cfg.remainingAt)) && epoch(cfg.remainingAt) <= now)
    entries.push({ id: `inventory:${cfg.remainingAt}`, at: cfg.remainingAt, kind: 'refill', details: { remainingGrams: cfg.remainingGrams } });
  for (const event of telemetry.events ?? []) if (event.deviceRef === device.ref && event.type === 'food_dispensed' && epoch(event.at) <= now)
    entries.push({ ...event, kind: 'dispense' });
  let remaining = null, anchor = null, lastRefill = null, knownPortions = 0, missingAmounts = 0;
  for (const entry of ordered(entries)) {
    if (entry.kind === 'refill') {
      const details = entry.details ?? {};
      lastRefill = entry;
      if (nonnegative(details.remainingGrams)) { remaining = details.remainingGrams; anchor = entry; knownPortions = 0; missingAmounts = 0; }
      else if (details.filledToCapacity === true && positive(cfg.capacityGrams)) { remaining = cfg.capacityGrams; anchor = entry; knownPortions = 0; missingAmounts = 0; }
      else if (nonnegative(details.addedGrams) && remaining !== null) remaining += details.addedGrams;
      else { remaining = null; anchor = null; knownPortions = 0; missingAmounts = 0; }
    } else if (remaining !== null) {
      if (nonnegative(entry.values?.portions)) { knownPortions += entry.values.portions; remaining -= entry.values.portions * cfg.gramsPerPortion; }
      else missingAmounts++;
    }
  }
  return { remaining: remaining === null ? null : Math.max(0, remaining), anchor, lastRefill, knownPortions, missingAmounts };
}
function foodCard(device, logs, cfg, telemetry, now) {
  const card = intervalCard(device, 'food_refill', logs, cfg, now);
  adoptEarlier(card, learnedWarningCard(device, 'food_refill', logs, cfg, telemetry, now));
  if (positive(cfg.gramsPerPortion)) {
    const stock = inventory(device, cfg, logs, telemetry, now), rate = foodRate(device, cfg, telemetry, now);
    if (stock.anchor && stock.remaining !== null && rate.dailyGrams > 0) {
      const candidate = baseCard(device, 'food_refill', logs), reserve = nonnegative(cfg.reserveGrams) ? cfg.reserveGrams : 0;
      predict(candidate, now + Math.max(0, stock.remaining - reserve) / rate.dailyGrams * DAY, cfg, now, {
        anchor: epoch(stock.lastRefill?.at ?? stock.anchor.at), cycleKey: stock.lastRefill?.source === 'owner' ? `owner:${stock.lastRefill.id}` : `inventory:${stock.anchor.at}`,
        reason: 'Owner-entered supply and portion calibration, less recorded dispensing, projected using current recurring plans.',
        basis: [`Owner-entered portion calibration: ${cfg.gramsPerPortion} grams per portion.`,
          `${stock.knownPortions} recorded portions since the inventory baseline; vendor history is bounded and may omit feeds.`,
          `${Number(rate.dailyGrams.toFixed(2))} estimated grams per day from recurring plans and sufficiently observed manual feeds.`,
          'This is an inventory model, not a measured hopper level or grams eaten.',
          'The binary low-food sensor does not reveal its remaining-grams threshold.'],
        estimate: { remainingGrams: stock.remaining, remainingGramsKind: 'model_estimate', recordedConsumptionGrams: stock.knownPortions * cfg.gramsPerPortion,
          missingAmountEvents: stock.missingAmounts, dailyGrams: rate.dailyGrams, reserveGrams: reserve,
          gramsPerPortion: cfg.gramsPerPortion, inventoryAt: stock.anchor.at, capacityGrams: positive(cfg.capacityGrams) ? cfg.capacityGrams : null,
          measuredHopperLevel: false, uncertainty: 'Unrecorded dispensing and portion-weight variation can make the supply lower than this estimate.' } });
      adoptEarlier(card, candidate);
      card.estimate = { ...candidate.estimate, ...card.estimate };
    } else if (!card.dueAt) card.learning.needed = [!stock.anchor ? 'Enter a current food amount, or log a refill to a known capacity.' : 'Add an enabled recurring plan or enter a refill interval.'];
  } else if (!card.dueAt) card.learning.needed = ['Enter measured grams per feeder portion and a food-supply baseline, or record warning cycles/set an interval.'];
  const lastBaseline = epoch(cfg.remainingAt) > epoch(logs.at(-1)?.at) || (!logs.length && iso(epoch(cfg.remainingAt)))
    ? { at: cfg.remainingAt } : logs.at(-1);
  const warning = activeFoodWarning(telemetry, device.ref, lastBaseline, now);
  if (warning) {
    card.status = 'alert'; card.dueAt = warning.at; card.remindAt = warning.at;
    card.confidence = { level: 'medium', reason: 'The feeder explicitly reported low food.' };
    card.basis.push('An explicit recent low-food signal is active; it provides no exact remaining amount.');
    card.summary = 'The feeder has reported low food. Check and refill it.';
    card.estimate.sensorLow = true;
  } else if (!card.dueAt) card.summary = card.learning.needed[0] || card.summary;
  return card;
}
function usageSegment(rows) {
  let start = 0;
  for (let i = 1; i < rows.length; i++) if (rows[i].values.count < rows[i - 1].values.count
    || (rows[i].values.resetAt && rows[i].values.resetAt !== rows[i - 1].values.resetAt)) start = i;
  return rows.slice(start);
}
function wasteCard(device, logs, cfg, telemetry, now) {
  const card = intervalCard(device, 'waste_empty', logs, cfg, now);
  adoptEarlier(card, learnedWarningCard(device, 'waste_empty', logs, cfg, telemetry, now));
  const all = observationRows(telemetry, device.ref, 'waste_usage', now).filter(row => nonnegative(row.values?.count));
  const segment = usageSegment(all), last = segment.at(-1), completed = logs.at(-1), lastAt = epoch(completed?.at);
  if (!last) return card;
  card.estimate.vendorUsageCount = last.values.count;
  card.estimate.vendorReportedPercentage = number(last.values.vendorPercentage) ? last.values.vendorPercentage : null;
  const baseline = Number.isFinite(lastAt) ? segment.filter(row => epoch(row.at) <= lastAt).at(-1) : null;
  const effective = Math.max(0, last.values.count - (baseline?.values.count ?? 0));
  const fraction = number(cfg.earlyFraction) && cfg.earlyFraction > 0 && cfg.earlyFraction < 1 ? cfg.earlyFraction : 0.8;
  const threshold = positive(cfg.earlyCount) ? cfg.earlyCount : positive(last.values.warningCount) ? Math.max(1, Math.floor(last.values.warningCount * fraction)) : null;
  card.estimate = { ...card.estimate, countSinceRecordedEmpty: effective, earlyCount: threshold, measuredFillLevel: false };
  card.basis.push('AIRPET reports a usage counter; it is not a measured waste volume or a stool count.');
  if (Number.isFinite(lastAt) && epoch(last.at) <= lastAt) { card.learning.needed.push('Wait for a new counter observation after the logged emptying.'); return card; }
  if (now - epoch(last.at) > 36 * HOUR) {
    if (!card.dueAt) { card.status = 'unavailable'; card.summary = 'Refresh the litter-box counter before projecting its next emptying.'; }
    return card;
  }
  if (threshold) {
    const points = segment.filter(row => !Number.isFinite(lastAt) || epoch(row.at) >= lastAt);
    const first = points[0], span = first ? epoch(last.at) - epoch(first.at) : 0;
    const rate = span >= 12 * HOUR && last.values.count > first.values.count ? (last.values.count - first.values.count) / (span / DAY) : null;
    if (effective >= threshold || rate) {
      const candidate = baseCard(device, 'waste_empty', logs);
      const cycleKey = completed ? `owner:${completed.id}` : telemetry.cycleAnchors?.[`${device.ref}:waste_usage`]?.key ?? `counter:${segment[0].id}`;
      predict(candidate, effective >= threshold ? epoch(last.at) : epoch(last.at) + (threshold - effective) / rate * DAY, cfg, now, {
        anchor: Number.isFinite(lastAt) ? lastAt : epoch(segment[0].at), cycleKey,
        level: points.length >= 3 && span >= 2 * DAY ? 'medium' : 'low', reason: 'Projection of the observed AIRPET usage counter, not bin volume.',
        basis: [`Early counter target: ${threshold}${positive(last.values.warningCount) ? `; vendor warning-count setting: ${last.values.warningCount}` : ''}.`,
          rate ? `${Number(rate.toFixed(2))} counter uses per day across ${Number((span / DAY).toFixed(2))} observed days.` : 'The current counter has reached the selected early target.'],
        estimate: { countSinceRecordedEmpty: effective, earlyCount: threshold, countsPerDay: rate, measuredFillLevel: false, observationsInCycle: points.length } });
      adoptEarlier(card, candidate);
    } else if (!card.dueAt) card.learning.needed = ['Collect increasing counter readings at least 12 hours apart, or set an emptying interval.'];
  } else if (!card.dueAt) card.learning.needed = ['Set an early counter target or an emptying interval.'];
  return card;
}
function countdownCard(device, type, logs, cfg, telemetry, now) {
  const card = intervalCard(device, type, logs, cfg, now), observationType = type === 'deodorant_replace' ? 'deodorant_status' : 'desiccant_status';
  let rows = observationRows(telemetry, device.ref, observationType, now).filter(row => number(row.values?.remainingDays));
  const completed = logs.at(-1);
  const savedAnchor = telemetry.cycleAnchors?.[`${device.ref}:${observationType}`];
  if (completed) {
    // Owner logs describe physical work; vendor counters may still need their
    // separate reset. Do not immediately re-alert on that unchanged old counter.
    const reset = rows.findIndex((row, i) => i > 0 && epoch(row.at) >= epoch(completed.at)
      && row.values.remainingDays > rows[i - 1].values.remainingDays + 1);
    const savedReset = savedAnchor?.resetObserved === true && epoch(savedAnchor.startedAt) >= epoch(completed.at);
    if (reset < 0 && !savedReset) {
      card.basis.push('The physical replacement is recorded; an unchanged vendor countdown is not treated as a new replacement cycle.');
      return card;
    }
    rows = savedReset ? rows.filter(row => epoch(row.at) >= epoch(savedAnchor.startedAt)) : rows.slice(reset);
  }
  if (!rows.length) return card;
  let start = 0;
  for (let i = 1; i < rows.length; i++) if (rows[i].values.remainingDays > rows[i - 1].values.remainingDays + 1) start = i;
  const segment = rows.slice(start), last = segment.at(-1);
  const currentAnchor = savedAnchor && epoch(savedAnchor.lastAt) >= epoch(last.at) ? savedAnchor : null;
  const due = Math.min(epoch(currentAnchor?.earliestDueAt) || Infinity, ...segment.map(row => epoch(row.at) + Math.max(0, row.values.remainingDays) * DAY));
  const candidate = baseCard(device, type, logs);
  predict(candidate, due, cfg, now, { anchor: epoch(segment[0].at),
    cycleKey: completed ? `owner:${completed.id}` : currentAnchor?.key ?? (start > 0 ? `reminder-reset:${segment[0].id}` : `reminder:${segment[0].id}`),
    level: now - epoch(last.at) <= 36 * HOUR ? 'medium' : 'low', reason: 'Vendor reminder countdown, with whole-day precision.',
    basis: [`Vendor last reported ${last.values.remainingDays} days remaining.`, 'A reminder reset is not proof that the consumable was physically replaced.'],
    estimate: { vendorRemainingDays: last.values.remainingDays, observedAt: last.at, precisionDays: 1 } });
  adoptEarlier(card, candidate);
  if (last.values.expired === true || last.values.remainingDays <= 0) {
    card.status = 'alert'; card.summary = 'The vendor replacement reminder is due.';
  }
  return card;
}

export function buildMaintenance({ now = Date.now(), telemetry = {}, maintenanceEvents = [], settings = {} } = {}) {
  now = epoch(now);
  if (!Number.isFinite(now)) throw new TypeError('A valid forecast time is required.');
  const ownerEvents = normalizeMaintenanceEvents(maintenanceEvents).filter(event => epoch(event.at) <= now);
  const vendorEvents = boundedRows([], telemetry.events, { now, retentionDays: 3650, max: 10000 });
  telemetry = { ...telemetry, events: vendorEvents,
    observations: boundedRows([], telemetry.observations, { now, retentionDays: 3650, max: 10000 }) };
  const cards = [], derived = [];
  for (const device of new Map((telemetry.devices ?? []).map(value => [value.ref, value])).values()) {
    if (!refValid(device.ref) || !['airpet', 'petlibro'].includes(device.provider)) continue;
    const kinds = device.provider === 'petlibro' ? ['food_refill', 'feeder_clean', 'desiccant_replace']
      : ['waste_empty', 'litter_clean', 'litter_change', 'deodorant_replace'];
    for (const type of kinds) {
      const logs = ownerEvents.filter(event => event.deviceRef === device.ref && event.type === type);
      const cfg = object(settings.byDeviceRef?.[device.ref]?.[type]) ? settings.byDeviceRef[device.ref][type] : {};
      const card = type === 'food_refill' ? foodCard(device, logs, cfg, telemetry, now)
        : type === 'waste_empty' ? wasteCard(device, logs, cfg, telemetry, now)
          : ['deodorant_replace', 'desiccant_replace'].includes(type) ? countdownCard(device, type, logs, cfg, telemetry, now)
            : intervalCard(device, type, logs, cfg, now);
      if (!card.dueAt && card.status !== 'unavailable' && card.learning.needed.length) card.summary = card.learning.needed[0];
      // Muting changes notification delivery, never the device reading or care history.
      card.alertsMuted = cfg.alertsMuted === true;
      cards.push(card);
    }
    const rows = observationRows(telemetry, device.ref, 'waste_usage', now).filter(row => nonnegative(row.values?.count));
    for (let i = 1; i < rows.length; i++) if (rows[i].values.count < rows[i - 1].values.count) derived.push({
      id: `counter-reset:${rows[i].id}`, deviceRef: device.ref, provider: device.provider, type: 'waste_counter_reset',
      at: rows[i].at, source: 'derived', values: { previousCount: rows[i - 1].values.count, count: rows[i].values.count, physicalEmptyConfirmed: false } });
  }
  return { version: 1, generatedAt: iso(now), events: ordered([...vendorEvents, ...ownerEvents, ...derived]), cards };
}
