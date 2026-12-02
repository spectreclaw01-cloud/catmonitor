const DAY = 86_400_000;
const MANUAL_SOURCES = new Set(['manual', 'owner', 'scale', 'veterinarian']);
const units = new Set(['kg', 'g', 'lb']);
const time = row => Number.isFinite(Date.parse(row.measuredAt)) ? Date.parse(row.measuredAt) : -Infinity;
const newestFirst = (a, b) => time(b) - time(a);

/** Passive device imports cannot displace deliberate owner/veterinary records. */
export function retainMeasurements(measurements, limit = 4000) {
  const owner = measurements.filter(row => row.source !== 'litterbox').sort(newestFirst);
  const imported = measurements.filter(row => row.source === 'litterbox').sort(newestFirst);
  return [...owner.slice(0, limit), ...imported.slice(0, Math.max(0, limit - owner.length))].sort(newestFirst);
}

/** Old imports without a verifiable binding can be rebuilt from retained telemetry. */
export function reconcileImportedWeights({ profiles = [], measurements = [] } = {}) {
  const byId = new Map(profiles.map(profile => [profile.id, profile]));
  let removedStaleImports = 0;
  const compatible = measurements.filter(row => {
    if (row.source !== 'litterbox') return true;
    const profile = byId.get(row.catId);
    const valid = profile && row.confirmed === true && row.sourceCatRef === profile.vendorCatRef &&
      typeof row.sourceCatRef === 'string' && row.sourceCatRef.length > 0 && units.has(row.sourceWeightUnit) &&
      row.sourceWeightUnit === profile.deviceWeightUnit && row.normalizedWeightUnit === 'kg' &&
      typeof row.sourceEventId === 'string' && row.sourceEventId.length > 0 &&
      Number.isFinite(row.weightKg) && row.weightKg > 0 && Number.isFinite(time(row));
    if (!valid) removedStaleImports++;
    return valid;
  });
  return { measurements: retainMeasurements(compatible), removedStaleImports };
}

/** Import only opted-in, identified readings. Never assign an unknown visit by mass. */
export function importIdentifiedWeights({ profiles = [], measurements = [], telemetry, now = Date.now() } = {}) {
  const reconciled = reconcileImportedWeights({ profiles, measurements });
  const output = [...reconciled.measurements];
  const seen = new Set(output.map(row => row.sourceEventId).filter(Boolean));
  const baselineByCat = new Map();
  for (const row of output) {
    if (!MANUAL_SOURCES.has(row.source) || !Number.isFinite(row.weightKg) || row.weightKg <= 0 || !Number.isFinite(time(row))) continue;
    if (!baselineByCat.has(row.catId)) baselineByCat.set(row.catId, []);
    baselineByCat.get(row.catId).push(row);
  }
  const stats = { imported: 0, unassigned: 0, missingBaseline: 0, outOfRange: 0, duplicate: 0,
    removedStaleImports: reconciled.removedStaleImports, droppedImportedForRetention: 0, checkedAt: new Date(now).toISOString() };
  for (const event of telemetry?.events || []) {
    if (event.type !== 'litter_visit') continue;
    if (!event.catRef || event.values?.assigned !== true) { stats.unassigned++; continue; }
    if (typeof event.id !== 'string' || !event.id || event.id.length > 160) continue;
    const matches = profiles.filter(profile => profile.syncLitterWeights === true && profile.vendorCatRef === event.catRef);
    if (matches.length !== 1) continue;
    const profile = matches[0], unit = profile.deviceWeightUnit, raw = event.values?.weight?.value;
    if (!units.has(unit) || typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    const at = Date.parse(event.at);
    if (!Number.isFinite(at) || at > now || now - at > 90 * DAY) continue;
    if (seen.has(event.id)) { stats.duplicate++; continue; }
    const kg = raw * (unit === 'g' ? 0.001 : unit === 'lb' ? 0.45359237 : 1);
    const baseline = (baselineByCat.get(profile.id) || [])
      .filter(row => Math.abs(time(row) - at) <= 90 * DAY)
      .sort((a, b) => Math.abs(time(a) - at) - Math.abs(time(b) - at))[0];
    if (!baseline) { stats.missingBaseline++; continue; }
    // Broad plausibility gate, not a clinical loss threshold or identity inference.
    if (kg < 0.5 || kg > 30 || Math.abs(kg - baseline.weightKg) / baseline.weightKg > 0.20) { stats.outOfRange++; continue; }
    output.push({ id: `scale_${event.id}`, catId: profile.id, weightKg: Math.round(kg * 1000) / 1000,
      measuredAt: new Date(at).toISOString(), source: 'litterbox', confirmed: true, sourceEventId: event.id,
      sourceCatRef: event.catRef, sourceWeightUnit: unit, normalizedWeightUnit: 'kg',
      ...(typeof event.deviceRef === 'string' ? { sourceDeviceRef: event.deviceRef } : {}) });
    seen.add(event.id); stats.imported++;
  }
  const retained = retainMeasurements(output);
  stats.droppedImportedForRetention = output.filter(row => row.source === 'litterbox').length - retained.filter(row => row.source === 'litterbox').length;
  return { measurements: retained, stats };
}
