// Observed bathroom activity, not a diagnosis or an input to calorie restriction.
const DAY = 86_400_000;
const HOUR = 3_600_000;
const timestamp = value => typeof value === 'string' ? Date.parse(value) : NaN;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const duration = row => finite(row.values?.durationSeconds) && row.values.durationSeconds >= 0 && row.values.durationSeconds <= 86_400
  ? row.values.durationSeconds : null;
const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a,b) => a-b), middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle-1] + sorted[middle]) / 2;
};

function observedRows(telemetry, now) {
  const rows = new Map();
  for (const row of Array.isArray(telemetry.events) ? telemetry.events : []) {
    const at = timestamp(row?.at);
    if (row?.provider !== 'airpet' || row.source !== 'vendor' || typeof row.id !== 'string' || !row.id ||
      !Number.isFinite(at) || at > now || at <= now - 180 * DAY ||
      !['litter_visit','litter_observation'].includes(row.type)) continue;
    rows.set(`${row.deviceRef}:${row.id}`, row);
  }
  return [...rows.values()].sort((a,b) => timestamp(b.at)-timestamp(a.at));
}

function historyCoverage(telemetry, now) {
  const rows = (Array.isArray(telemetry.coverage) ? telemetry.coverage : [])
    .filter(row => row.provider === 'airpet' && row.source === 'litter_history' &&
      Number.isFinite(timestamp(row.to)) && timestamp(row.to) <= now)
    .sort((a,b) => timestamp(b.to)-timestamp(a.to));
  const devices = (telemetry.devices || []).filter(row => row.provider === 'airpet');
  const latest = new Map();
  for (const row of rows) if (!latest.has(row.deviceRef)) latest.set(row.deviceRef,row);
  const lastCheckedAt = rows[0]?.to || null;
  const stale = !lastCheckedAt || now - timestamp(lastCheckedAt) > 2 * HOUR ||
    devices.some(device => !latest.has(device.ref) || now - timestamp(latest.get(device.ref).to) > 2 * HOUR);
  const refreshFailed = (telemetry.errors || []).some(error => error.provider === 'airpet' &&
    (!error.operation || /records|history|connection|telemetry|login|devices/i.test(error.operation)));
  const status = rows.length ? 'partial' : 'unavailable';
  const reason = !rows.length ? 'No litter-history coverage has been received.'
    : refreshFailed ? 'A litter-history refresh failed. The retained records are incomplete.'
    : stale ? 'Litter-history records are stale or missing for a device. The counts are incomplete.'
    : 'The vendor returns a limited history. Counts describe received visits, not every bathroom trip.';
  // Even an unsaturated page does not prove complete history or urine/stool output.
  return {status,lastCheckedAt,stale,refreshFailed,reason};
}

/** Exact vendor identity only. No matching by weight, visit duration or household order. */
export function buildBathroomTrends({profiles = [],telemetry = {},now = Date.now()} = {}) {
  const rows = observedRows(telemetry,now), coverage = historyCoverage(telemetry,now);
  const visits = rows.filter(row => row.type === 'litter_visit' && row.values?.vendorEventType === 3);
  const lastDay = row => timestamp(row.at) > now - DAY;
  const lastWeek = row => timestamp(row.at) > now - 7 * DAY;
  const profileMatches = new Map();
  for (const profile of profiles) {
    if (typeof profile.vendorCatRef !== 'string' || !profile.vendorCatRef) continue;
    profileMatches.set(profile.vendorCatRef,[...(profileMatches.get(profile.vendorCatRef) || []),profile.id]);
  }
  const identified = row => row.values?.assigned === true && typeof row.catRef === 'string' && Boolean(row.catRef);
  const matched = row => identified(row) && profileMatches.get(row.catRef)?.length === 1;
  const byCat = Object.fromEntries(profiles.map(profile => {
    const linked = Boolean(profile.vendorCatRef) && profileMatches.get(profile.vendorCatRef)?.length === 1;
    const observed = linked ? visits.filter(row => matched(row) && row.catRef === profile.vendorCatRef) : [];
    const current = observed.filter(lastDay).length;
    const previous = observed.filter(row => timestamp(row.at) <= now - DAY && timestamp(row.at) > now - 2 * DAY).length;
    return [profile.id,{
      catId:profile.id,linked,status:!linked ? 'unlinked' : observed.length ? 'observing' : 'no_matched_records',
      lastVisitAt:observed[0]?.at || null,
      counts:{last24Hours:current,previous24Hours:previous,last7Days:observed.filter(lastWeek).length},
      changeLast24Hours:current-previous,
      medianDurationSeconds:median(observed.filter(lastWeek).map(duration).filter(value => value !== null)),
      recentVisits:observed.slice(0,10).map(row => ({id:row.id,at:row.at,durationSeconds:duration(row)})),
      coverage:{...coverage},
    }];
  }));
  return {
    version:1,generatedAt:new Date(now).toISOString(),classification:'visits_only',calorieInput:false,byCat,
    household:{counts:{
      visitsLast24Hours:visits.filter(lastDay).length,
      unassignedVisitsLast24Hours:visits.filter(row => lastDay(row) && !identified(row)).length,
      unmatchedVisitsLast24Hours:visits.filter(row => lastDay(row) && identified(row) && !matched(row)).length,
      otherObservationsLast24Hours:rows.filter(row => lastDay(row) && !visits.includes(row)).length,
    },coverage:{...coverage}},
    note:'A recorded litter-box visit does not establish urination or a bowel movement. Missing records do not establish that a cat has stopped going. Bathroom activity does not change calorie targets.',
  };
}
