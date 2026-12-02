import { createHash } from 'node:crypto';

export const BODY_FIELDS = ['chestCm', 'abdomenCm', 'bodyLengthCm', 'hindlimbCm', 'bcs'];
export const MEASUREMENT_HISTORY_LIMIT = 4000;
const DAY = 86_400_000;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const round = value => finite(value) ? Math.round(value * 1e6) / 1e6 : null;
const identity = row => `${row.catId}\u0000${row.id}`;

/** Record identity is local to one measurement kind. Existing audit values win. */
export function uniqueRecords(...lists) {
  const records = new Map();
  for (const list of lists) for (const row of list || []) if (row && typeof row.id === 'string' && !records.has(row.id)) records.set(row.id, row);
  return [...records.values()];
}

/** A correction replaces a value in calculations, never its original record. */
export function activeMeasurementRecords(records = []) {
  const superseded = new Set(records.filter(row => row.supersedesId).map(row => `${row.catId}\u0000${row.supersedesId}`));
  return records.filter(row => !superseded.has(identity(row)));
}

export function historyWithStatus(records = [], activeIds) {
  const corrected = new Map(records.filter(row => row.supersedesId).map(row => [`${row.catId}\u0000${row.supersedesId}`, row.id]));
  return records.map(row => ({ ...row, isCurrent: !corrected.has(identity(row)) && (!activeIds || activeIds.has(row.id)), supersededBy: corrected.get(identity(row)) || null,
    ...(!corrected.has(identity(row)) && activeIds && !activeIds.has(row.id) ? { excludedReason: 'device_mapping_or_retention' } : {}) }));
}

export function bodyValues(profile = {}) {
  profile ||= {};
  const values = {};
  for (const field of BODY_FIELDS) {
    const value = field === 'bcs' ? profile.bcs : profile.body?.[field];
    if (finite(value)) values[field] = value;
  }
  return values;
}

/** Legacy profile saves did not establish a measurement date. Do not invent one. */
export function withLegacyBodyBaselines(profiles = [], records = []) {
  const output = [...records];
  for (const profile of profiles) {
    if (output.some(row => row.catId === profile.id)) continue;
    const values = bodyValues(profile);
    if (!Object.keys(values).length) continue;
    output.push({ id: `baseline_${createHash('sha256').update(String(profile.id)).digest('hex').slice(0, 24)}`, catId: profile.id,
      ...values, measuredAt: timestamp(profile.body?.measuredAt) === null ? null : profile.body.measuredAt,
      recordedAt: null, source: 'profile_baseline', legacy: true,
      ...(profile.body?.notes ? { notes: profile.body.notes } : {}) });
  }
  return output;
}

/** Adds backward-compatible audit collections without deleting any old records. */
export function ensureMeasurementHistory(state) {
  state.bodyMeasurements = withLegacyBodyBaselines(state.profiles, state.bodyMeasurements || []);
  state.weightHistory = uniqueRecords(state.weightHistory, (state.measurements || []).filter(row => row.source !== 'litterbox'));
  return state;
}

export function weightHistoryRecords(state) {
  return uniqueRecords(state.weightHistory, state.measurements);
}

/** Undated legacy values come first. Save time orders later undated edits only. */
export function chronologicalRecords(records = []) {
  return records.map((row, index) => ({ row, index })).sort((a, b) => {
    const at = timestamp(a.row.measuredAt) ?? (a.row.legacy ? -Infinity : timestamp(a.row.recordedAt) ?? -Infinity);
    const bt = timestamp(b.row.measuredAt) ?? (b.row.legacy ? -Infinity : timestamp(b.row.recordedAt) ?? -Infinity);
    if (at !== bt) return at < bt ? -1 : 1;
    const savedA = timestamp(a.row.recordedAt) ?? -Infinity, savedB = timestamp(b.row.recordedAt) ?? -Infinity;
    return savedA !== savedB ? (savedA < savedB ? -1 : 1) : a.index - b.index;
  }).map(item => item.row);
}

/** Partial dated readings update only fields measured; backdated rows stay history. */
export function synchronizeProfileBodies(state) {
  const active = activeMeasurementRecords(state.bodyMeasurements || []);
  state.profiles = state.profiles.map(profile => {
    const records = chronologicalRecords(active.filter(row => row.catId === profile.id));
    if (!records.length) return profile;
    const result = { ...profile }, body = { ...(profile.body || {}) };
    delete result.bcs;
    for(const field of BODY_FIELDS)if(field!=='bcs')delete body[field];
    delete body.measuredAt;
    let latestDimensions;
    for (const row of records) {
      for (const field of BODY_FIELDS) if (finite(row[field])) {
        if (field === 'bcs') result.bcs = row[field];
        else { body[field] = row[field]; latestDimensions = row; }
      }
    }
    if (latestDimensions) {
      body.measuredAt = latestDimensions.measuredAt || null;
    }
    if(profile.body || latestDimensions)result.body = body;
    return result;
  });
  return state;
}

function direction(field, delta) {
  if (!finite(delta)) return 'unknown';
  if (Math.abs(delta) < 1e-9) return 'unchanged';
  if (field === 'weightKg') return delta < 0 ? 'lighter' : 'heavier';
  if (field === 'bcs') return delta < 0 ? 'lower' : 'higher';
  return delta < 0 ? 'smaller' : 'larger';
}

function difference(from, to) {
  if (!finite(from) || !finite(to)) return { delta: null, deltaPercent: null };
  return { delta: round(to - from), deltaPercent: from > 0 ? round((to - from) / from * 100) : null };
}

function fieldTrend(records, field) {
  const observed = records.filter(row => finite(row[field]));
  const latest = observed.at(-1), previous = observed.at(-2), baseline = observed[0];
  const currentDifference = difference(previous?.[field], latest?.[field]);
  const baselineDifference = observed.length > 1 ? difference(baseline?.[field], latest?.[field]) : { delta: null, deltaPercent: null };
  const latestTime = timestamp(latest?.measuredAt), previousTime = timestamp(previous?.measuredAt);
  return { value: latest?.[field] ?? null, previousValue: previous?.[field] ?? null, baselineValue: baseline?.[field] ?? null,
    ...currentDifference, baselineDelta: baselineDifference.delta, baselineDeltaPercent: baselineDifference.deltaPercent,
    direction: direction(field, currentDifference.delta), measuredAt: latest?.measuredAt || null, previousMeasuredAt: previous?.measuredAt || null,
    baselineMeasuredAt: baseline?.measuredAt || null, recordId: latest?.id || null,
    spanDays: latestTime !== null && previousTime !== null ? round((latestTime - previousTime) / DAY) : null };
}

export function buildBodyTrends({ profiles = [], bodyMeasurements = [], measurements = [] } = {}) {
  const history = withLegacyBodyBaselines(profiles, bodyMeasurements);
  const active = activeMeasurementRecords(history), weights = activeMeasurementRecords(measurements);
  return Object.fromEntries(profiles.map(profile => {
    const all = history.filter(row => row.catId === profile.id);
    const records = chronologicalRecords(active.filter(row => row.catId === profile.id));
    const known = {}, changes = [];
    for (const row of records) {
      const rowChanges = [];
      for (const field of BODY_FIELDS) if (finite(row[field])) {
        if (finite(known[field])) {
          const delta = difference(known[field], row[field]);
          rowChanges.push({ field, from: known[field], to: row[field], ...delta, direction: direction(field, delta.delta) });
        }
        known[field] = row[field];
      }
      if (rowChanges.length) changes.push({ id: row.id, measuredAt: row.measuredAt || null, recordedAt: row.recordedAt || null, changes: rowChanges });
    }
    return [profile.id, { count: records.length, datedCount: records.filter(row => timestamp(row.measuredAt) !== null).length,
      historyCount: all.length, correctionCount: all.filter(row => row.supersedesId).length,
      latest: records.at(-1) || null, previous: records.at(-2) || null, baseline: records[0] || null,
      fields: Object.fromEntries(BODY_FIELDS.map(field => [field, fieldTrend(records, field)])),
      weight: fieldTrend(chronologicalRecords(weights.filter(row => row.catId === profile.id)), 'weightKg'), changes,
      comparisonNote: 'Tape measurements show changes in size, not a body-fat diagnosis. Unknown measurement dates stay unknown; compare similar posture and tape placement.' }];
  }));
}
