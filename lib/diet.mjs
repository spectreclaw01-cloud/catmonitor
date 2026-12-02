// Pure, browser-safe calculation. No persistence, network, timers, or device writes.
export const DIET_SOURCES = Object.freeze([
  { id: 'aaha-2021', title: 'AAHA 2021 Nutrition and Weight Management Guidelines', url: 'https://www.aaha.org/wp-content/uploads/2021/06/new-2021-aaha-nutrition-and-weight-management-guidelines-with-ref.pdf' },
  { id: 'aaha-followup', title: 'AAHA weight-management follow-up checklist', url: 'https://www.aaha.org/wp-content/uploads/globalassets/02-guidelines/weight-management/weight-management-checklists' },
  { id: 'aaha-diet', title: 'AAHA: therapeutic diets during calorie restriction', url: 'https://www.aaha.org/resources/2021-aaha-nutrition-and-weight-management-guidelines/use-of-therapeutic-diets-designed-to-promote-weight-loss/' },
  { id: 'wsava-bcs', title: 'WSAVA 2025 cat body condition score chart', url: 'https://wsava.org/wp-content/uploads/2025/06/WSAVA_BCSCat_BCSCat_Nutrition_250612.pdf' },
  { id: 'wsava-assessment', title: 'WSAVA nutritional assessment guidelines', url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC11107980/' },
  { id: 'cornell-appetite', title: 'Cornell Feline Health Center: anorexia', url: 'https://www.vet.cornell.edu/departments-centers-and-institutes/cornell-feline-health-center/health-information/feline-health-topics/anorexia' },
  { id: 'cornell-meals', title: 'Cornell: how often to feed a cat', url: 'https://www.vet.cornell.edu/departments/cornell-feline-health-center/health-information/feline-health-topics/how-often-should-you-feed-your-cat' },
]);

const DAY = 86_400_000;
const POLICY = Object.freeze({ trendWindowDays: 42, minimumTrendDays: 14, minimumWeighInDays: 3,
  recentWeightDays: 14, changeIntervalDays: 14, maximumChangeFraction: 0.05,
  maximumCalibrationCv: 0.10, maximumTrendResidualPercent: 3,
  lossRangePercentPerWeek: [0.5, 2], maxMeals: 10, maxPortionsPerMeal: 48 });
// These are conservative product review bounds, not veterinary prescriptions.
export const DIET_MODES = Object.freeze({
  hold: Object.freeze({ label: 'Hold intake', maximumPercentPerReview: 0, minimumDaysBetweenChanges: 14, preferredLossRangePercentPerWeek: null }),
  gentle: Object.freeze({ label: 'Gentle', maximumPercentPerReview: 2.5, minimumDaysBetweenChanges: 21, preferredLossRangePercentPerWeek: Object.freeze([0.5, 1]) }),
  standard: Object.freeze({ label: 'Standard', maximumPercentPerReview: 5, minimumDaysBetweenChanges: 14, preferredLossRangePercentPerWeek: Object.freeze([0.5, 1]) }),
  clinician: Object.freeze({ label: 'Clinician guided', maximumPercentPerReview: 5, minimumDaysBetweenChanges: 14, preferredLossRangePercentPerWeek: Object.freeze([0.5, 2]) }),
});
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const finite = value => typeof value === 'number' && Number.isFinite(value);
const positive = value => finite(value) && value > 0;
const nonnegative = value => finite(value) && value >= 0;
const round = (value, digits = 2) => finite(value) ? Math.round((value + Number.EPSILON) * 10 ** digits) / 10 ** digits : null;
const median = values => {
  if (!values.length) return null;
  const ordered = [...values].sort((a, b) => a - b), middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
};
function timestamp(value) {
  if (value instanceof Date) return Number.isFinite(value.valueOf()) ? value.valueOf() : null;
  if (finite(value)) return Math.abs(value) <= 8.64e15 ? value : null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) return null;
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
const iso = value => value === null ? null : new Date(value).toISOString();
const rer = kg => positive(kg) ? 70 * kg ** 0.75 : null;
const clockTime = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const clockMinutes = value => { const [hours, minutes] = value.split(':').map(Number); return hours * 60 + minutes; };
const formatClock = value => { const minutes = value % 1440; return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`; };

function mealTiming(meals, count, need) {
  const timingMode = meals.timingMode ?? (meals.times !== undefined ? 'custom' : 'evenly_spaced');
  const distribution = meals.distribution ?? 'even';
  let times = null, windowStart = null, windowEnd = null;
  if (!['even', 'earlier', 'later'].includes(distribution)) need('meals.distribution', 'Choose even portions, or place the extra whole portions earlier or later.');
  if (!['evenly_spaced', 'window', 'custom'].includes(timingMode)) need('meals.timingMode', 'Choose evenly spaced, a feeding window, or custom meal times.');
  else if (timingMode === 'custom') {
    if (!Array.isArray(meals.times) || meals.times.length !== count || !meals.times.every(clockTime) || new Set(meals.times).size !== meals.times.length) need('meals.times', 'Provide one distinct HH:mm device-local time for each meal.');
    else times = [...meals.times].sort();
  } else if (timingMode === 'window') {
    if (!clockTime(meals.windowStart) || !clockTime(meals.windowEnd) || meals.windowStart === meals.windowEnd) need('meals.windowStart', 'Choose distinct start and end times for the feeding window. A window may cross midnight.');
    else if (count) {
      windowStart = meals.windowStart; windowEnd = meals.windowEnd;
      const first = clockMinutes(windowStart), duration = (clockMinutes(windowEnd) - first + 1440) % 1440;
      if (duration < count - 1) need('meals.windowEnd', 'Widen the feeding window so every meal has a distinct minute.');
      else times = Array.from({ length: count }, (_, index) => formatClock(first + (count === 1 ? 0 : Math.round(index * duration / (count - 1)))));
    }
  } else if (count) times = Array.from({ length: count }, (_, index) => formatClock(360 + Math.round(index * 1440 / count))).sort();
  return { times, timingMode, distribution, windowStart, windowEnd };
}

function portionDistribution(total, count, distribution) {
  const allocations = Array(count).fill(Math.floor(total / count)), remainder = total % count;
  // At most one extra whole portion per meal; no ratios or new calories are invented.
  for (let index = 0; index < remainder; index++) {
    const position = distribution === 'later' ? count - remainder + index : index;
    allocations[position]++;
  }
  return allocations;
}

function normalizeMeasurements(input, now, profileBody) {
  const container = object(input), rows = Array.isArray(input) ? input : Array.isArray(container.weights) ? container.weights : [];
  const bodyRows = [...(Array.isArray(input) ? input : Array.isArray(container.body) ? container.body : []), ...(profileBody ? [profileBody] : [])];
  const weights = [], body = [];
  let excludedWeightRows = 0;
  for (const raw of rows) {
    const row = object(raw), at = timestamp(row.measuredAt ?? row.at), kg = row.weightKg ?? row.kg;
    const source = row.source ?? 'manual';
    const identified = source !== 'litterbox' || row.confirmed === true;
    if (!positive(kg) || kg > 30 || at === null || at > now || !identified || !['manual', 'owner', 'scale', 'veterinarian', 'litterbox'].includes(source)) {
      if (row.weightKg !== undefined || row.kg !== undefined) excludedWeightRows++;
      continue;
    }
    weights.push({ at: iso(at), atMs: at, kg, source });
  }
  for (const raw of bodyRows) {
    const row = object(raw), at = timestamp(row.measuredAt ?? row.at);
    if (at === null || at > now) continue;
    const entry = { at: iso(at) };
    for (const key of ['chestCm', 'abdomenCm', 'bodyLengthCm', 'hindlimbCm']) if (positive(row[key]) && row[key] <= 300) entry[key] = row[key];
    if (Object.keys(entry).length > 1) body.push(entry);
  }
  weights.sort((a, b) => a.atMs - b.atMs); body.sort((a, b) => a.at.localeCompare(b.at));
  const grouped = new Map();
  for (const weight of weights) {
    const date = weight.at.slice(0, 10);
    if (!grouped.has(date)) grouped.set(date, []);
    grouped.get(date).push(weight);
  }
  const daily = [...grouped.values()].map(group => {
    const direct = group.filter(row => row.source !== 'litterbox'), preferred = direct.length ? direct : group;
    const kg = median(preferred.map(row => row.kg));
    return { atMs: Math.max(...preferred.map(row => row.atMs)), kg,
      spreadPercent: (Math.max(...preferred.map(row => row.kg)) - Math.min(...preferred.map(row => row.kg))) / kg * 100,
      source: direct.length ? 'scale_or_owner' : 'confirmed_litterbox' };
  }).sort((a, b) => a.atMs - b.atMs);
  return { daily, body, excludedWeightRows, acceptedWeightRows: weights.length };
}

function weightTrend(daily, now, baselineSince, minimumDays = POLICY.minimumTrendDays) {
  const start = Math.max(now - POLICY.trendWindowDays * DAY, baselineSince ?? -Infinity);
  const recent = daily.filter(row => row.atMs >= start);
  const first = recent[0], last = recent.at(-1);
  const spanDays = first && last ? (last.atMs - first.atMs) / DAY : null;
  const slopes = [];
  for (let i = 0; i < recent.length; i++) for (let j = i + 1; j < recent.length; j++) {
    const days = (recent[j].atMs - recent[i].atMs) / DAY;
    if (days >= 7) slopes.push((recent[j].kg - recent[i].kg) / days);
  }
  const slope = median(slopes);
  const intercept = slope === null ? null : median(recent.map(row => row.kg - slope * (row.atMs - first.atMs) / DAY));
  const residualPercent = intercept === null ? null : Math.max(...recent.map(row => Math.abs(row.kg - (intercept + slope * (row.atMs - first.atMs) / DAY)))) / first.kg * 100;
  const weeklyChangePercent = slope === null ? null : slope * 7 / first.kg * 100;
  const reasons = [];
  if (recent.length < POLICY.minimumWeighInDays) reasons.push('Record weights on at least three different days.');
  if (spanDays === null || spanDays < minimumDays) reasons.push(`Keep the same intake and gather at least ${minimumDays} days of weight measurements.`);
  if (!last || now - last.atMs > POLICY.recentWeightDays * DAY) reasons.push('Record a new weight; the latest reading is more than 14 days old.');
  if (recent.some(row => row.spreadPercent > 5) || (residualPercent !== null && residualPercent > POLICY.maximumTrendResidualPercent)) reasons.push('Weight readings disagree too much for calorie adjustment; repeat them on the same scale.');
  return { eligible: reasons.length === 0 && slope !== null, reasons, weighInDays: recent.length,
    spanDays: round(spanDays, 1), start: first ? iso(first.atMs) : null, end: last ? iso(last.atMs) : null,
    startWeightKg: first?.kg ?? null, endWeightKg: last?.kg ?? null,
    changeKgPerWeek: round(slope === null ? null : slope * 7, 3), changePercentPerWeek: round(weeklyChangePercent, 3),
    lossPercentPerWeek: round(weeklyChangePercent === null ? null : -weeklyChangePercent, 3),
    residualPercent: round(residualPercent, 2), method: 'Daily medians; median of slopes between readings at least seven days apart.',
    referenceLossRangePercentPerWeek: [...POLICY.lossRangePercentPerWeek], sourceIds: ['aaha-followup'] };
}

function portionCalibration(raw) {
  const input = object(raw), samples = [];
  for (const value of Array.isArray(input.samples) ? input.samples : []) {
    if (Number.isInteger(value?.portions) && value.portions > 0 && value.portions <= 480 && positive(value.grams)) samples.push({ portions: value.portions, grams: value.grams });
  }
  const samplePortions = samples.reduce((sum, row) => sum + row.portions, 0);
  const sampleGrams = samples.reduce((sum, row) => sum + row.grams, 0);
  const gramsPerPortion = samples.length ? sampleGrams / samplePortions : positive(input.gramsPerPortion) ? input.gramsPerPortion : null;
  const values = samples.map(row => row.grams / row.portions);
  const mean = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const cv = values.length > 1 ? Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)) / mean : null;
  return { ready: positive(gramsPerPortion) && (cv === null || cv <= POLICY.maximumCalibrationCv),
    gramsPerPortion: round(gramsPerPortion, 4), method: samples.length ? 'weighed_samples' : gramsPerPortion !== null ? 'owner_measured_value' : null,
    sampleCount: samples.length, sampledPortions: samplePortions || null, coefficientOfVariation: round(cv, 4),
    note: 'Weigh actual dispensed food for this feeder and kibble. Vendor volume units and eating-visit duration do not measure grams eaten.' };
}

/** See docs/diet-model.md for the versioned JSON contract and policy choices. */
export function calculateDietPlan(profile = {}, measurements = [], now = Date.now()) {
  const original = object(profile), p = { ...original,
    activity: ({ moderate: 'typical', inactive: 'low', active: 'high' })[original.activity] ?? original.activity,
    goal: ({ weight_loss: 'lose', loss: 'lose', weight_gain: 'gain' })[original.goal] ?? original.goal };
  const nowMs = timestamp(now), needsData = [], warnings = [], explanations = [];
  const need = (field, message, blocking = true, clinician = false) => {
    if (!needsData.some(item => item.field === field && item.blocking === blocking)) needsData.push({ field, message, blocking, for: blocking ? 'plan' : 'trend_adjustment', clinician });
  };
  const warn = (code, message, sourceIds = []) => { if (!warnings.some(item => item.code === code)) warnings.push({ code, message, sourceIds }); };
  if (nowMs === null) need('now', 'Provide a valid current date/time.');
  const clock = nowMs ?? 0, health = object(p.health), vet = object(p.veterinarian), food = object(p.food), intake = object(p.intake), meals = object(p.meals), diet = object(p.diet);
  const requestedMode = diet.mode ?? (p.goal === 'lose' ? 'standard' : 'hold');
  const validMode = Object.hasOwn(DIET_MODES, requestedMode);
  if (!validMode) need('diet.mode', 'Choose hold intake, gentle, standard, or clinician guided.');
  const mode = p.goal === 'lose' && validMode ? requestedMode : 'hold';
  const strategy = DIET_MODES[mode];
  const normalized = normalizeMeasurements(measurements, clock, p.body), latest = normalized.daily.at(-1);
  const currentWeightKg = latest?.kg ?? null;
  const since = timestamp(intake.since), changedAt = timestamp(intake.changedAt);
  const changedAtInvalid = intake.changedAt !== undefined && intake.changedAt !== null && changedAt === null;
  const baselineSince = since === null || changedAtInvalid ? null : Math.max(since, changedAt ?? since);
  const trend = weightTrend(normalized.daily, clock, null);
  const intakeTrend = weightTrend(normalized.daily, clock, baselineSince, strategy.minimumDaysBetweenChanges);
  const recentSafetyTrend = weightTrend(normalized.daily, clock, clock - 14 * DAY);
  const calibration = portionCalibration(p.calibration);
  const ageValid = nonnegative(p.ageMonths) && p.ageMonths <= 480;
  const bcsValid = Number.isInteger(p.bcs) && p.bcs >= 1 && p.bcs <= 9;
  const goalValid = ['maintain', 'lose', 'gain'].includes(p.goal);
  if (!ageValid) need('ageMonths', 'Enter the cat’s age in months.');
  if (typeof p.neutered !== 'boolean') need('neutered', 'Record whether the cat is spayed or neutered.');
  if (!['low', 'typical', 'high'].includes(p.activity)) need('activity', 'Choose the cat’s usual activity level.');
  if (!bcsValid) need('bcs', 'Assess body condition using the 1–9 chart; weight or a tape measure alone cannot supply this score.');
  if (!['normal', 'mild_loss', 'moderate_loss', 'severe_loss'].includes(p.muscleCondition)) need('muscleCondition', 'Record muscle condition separately from body condition before using a food proposal.');
  if (!goalValid) need('goal', 'Choose maintain, lose, or gain weight.');
  for (const key of ['medicalHistory', 'urinaryHistory', 'reducedAppetite', 'pregnantOrLactating']) {
    if (typeof health[key] !== 'boolean') need(`health.${key}`, 'Complete the health-history and appetite questions before using a diet proposal.');
  }
  if (!currentWeightKg) need('measurements.weights', 'Record a current weight in kilograms on a scale, with its measurement date.');
  else if (clock - latest.atMs > POLICY.recentWeightDays * DAY) need('measurements.weights', 'Record a weight from the last 14 days.');
  if (latest?.spreadPercent > 5) need('measurements.weights', 'Repeat the latest weigh-in; readings on that day differ by more than 5%.');
  if (normalized.excludedWeightRows) warn('EXCLUDED_WEIGHTS', `${normalized.excludedWeightRows} weight record(s) were excluded because date, units/source, identity confirmation, or value was unsuitable.`);
  const vetBudget = positive(vet.dailyKcal) ? vet.dailyKcal : null;
  const vetTarget = positive(vet.targetWeightKg) && vet.targetWeightKg <= 30 ? vet.targetWeightKg : null;
  const workingTarget = positive(p.targetWeightKg) && p.targetWeightKg <= 30 ? p.targetWeightKg : null;
  const targetWeightKg = vetTarget ?? workingTarget;
  const hasMuscleLoss = ['mild_loss', 'moderate_loss', 'severe_loss'].includes(p.muscleCondition);
  const clinicianRequired = health.medicalHistory === true || health.urinaryHistory === true || health.pregnantOrLactating === true ||
    (ageValid && p.ageMonths < 12) || (bcsValid && p.bcs < 4) || hasMuscleLoss || p.goal === 'gain' || mode === 'clinician';
  if (clinicianRequired && !vetBudget) need('veterinarian.dailyKcal', 'Enter the clinician-established daily calorie budget for this cat’s medical history or life stage.', true, true);
  if (clinicianRequired && !vetTarget) need('veterinarian.targetWeightKg', 'Enter the clinician-established target weight; a working target or tape measurement cannot replace it.', true, true);
  if (['lose', 'gain'].includes(p.goal) && !targetWeightKg) need('targetWeightKg', 'Enter a working target weight, or the target established by the veterinarian. No target is inferred from body dimensions.');
  if (p.goal === 'lose' && currentWeightKg && targetWeightKg && currentWeightKg <= targetWeightKg) need('goal', 'The recorded weight is at or below the target. Review the goal and maintenance intake before any further reduction.', true, clinicianRequired);
  if (p.goal === 'gain' && currentWeightKg && targetWeightKg && currentWeightKg >= targetWeightKg) need('goal', 'The recorded weight is already at or above the weight-gain target.', true, true);
  if (p.goal === 'lose' && bcsValid && p.bcs <= 5 && !vetBudget) need('veterinarian.dailyKcal', 'Weight loss is not inferred from a large frame or body weight when body condition is 5/9 or lower. Review the goal with the veterinarian.', true, true);
  if (health.reducedAppetite === true) {
    need('health.reducedAppetite', 'Contact the veterinarian promptly about reduced intake before making a calorie reduction. A cat not eating needs veterinary assessment.', true, true);
    warn('REDUCED_APPETITE', 'Do not use calorie restriction to respond to reduced appetite; Cornell notes that a sustained lack of eating can have serious effects within 24 hours.', ['cornell-appetite']);
  }
  if (bcsValid && p.bcs === 6) warn('BCS_CONTEXT', 'A score of 6/9 does not by itself establish a weight-loss target; WSAVA notes it may be acceptable for some cats, especially older cats.', ['wsava-bcs']);
  if (bcsValid && (p.bcs < 4 || p.bcs > 5)) warn('BODY_CONDITION_REVIEW', 'Body condition outside the usual ideal range warrants nutritional assessment; body and muscle condition should be assessed separately.', ['aaha-2021', 'wsava-assessment']);
  const referenceWeightKg = p.goal === 'lose' && targetWeightKg ? targetWeightKg : currentWeightKg;
  const referenceRer = rer(referenceWeightKg);
  const currentRer = rer(currentWeightKg);
  const factors = p.activity === 'low' ? [1, 1] : p.neutered === true ? [1.2, 1.4] : p.neutered === false ? [1.4, 1.6] : null;
  const maintenanceEstimateRange = ageValid && p.ageMonths >= 12 && currentRer && factors ? factors.map(factor => round(currentRer * factor, 1)) : null;
  const loggedIntake = positive(intake.dailyKcal) ? intake.dailyKcal : null;
  const minimum = positive(vet.minDailyKcal) ? vet.minDailyKcal : null;
  if (vet.minDailyKcal !== undefined && vet.minDailyKcal !== null && (!minimum || (vetBudget && minimum > vetBudget))) need('veterinarian.minDailyKcal', 'The clinician’s minimum must be positive and no greater than the clinician’s daily budget.', true, true);
  if (baselineSince !== null && baselineSince > clock) need('intake.since', 'The current-intake period cannot begin in the future.');
  const stableDays = baselineSince === null ? null : (clock - baselineSince) / DAY;
  const hasPeriod = baselineSince !== null && baselineSince <= clock;
  const eligible = intakeTrend.eligible && loggedIntake !== null && hasPeriod && stableDays >= strategy.minimumDaysBetweenChanges;
  if (!loggedIntake) need('intake.dailyKcal', vetBudget ? 'Record the total current daily intake to evaluate future trend adjustments.' : 'Enter the current total daily calorie intake from a complete food log, or a clinician-established daily calorie budget.', !vetBudget);
  if (!hasPeriod) need('intake.since', 'Record when the measured daily intake began; keep the last change date when a plan is changed.', false);
  if (changedAtInvalid) need('intake.changedAt', 'Enter a valid last-change date before evaluating a calorie adjustment.', false);
  if (hasPeriod && stableDays < strategy.minimumDaysBetweenChanges) need('intake.changedAt', `Hold the new intake while collecting at least ${strategy.minimumDaysBetweenChanges} days of measurements before another calorie adjustment.`, false);
  for (const reason of intakeTrend.reasons) need('measurements.trend', reason, false);
  let dailyKcal = vetBudget ?? loggedIntake;
  let source = vetBudget ? 'veterinarian' : loggedIntake ? 'current_intake_hold' : null;
  const minimumEnvelope = vetBudget && minimum ? Math.max(minimum, vetBudget * 0.9) : null;
  const maximumEnvelope = vetBudget ? vetBudget * 1.1 : null;
  if (vetBudget && vet.allowTrendAdjustment === true && minimum && loggedIntake !== null && loggedIntake >= minimumEnvelope && loggedIntake <= maximumEnvelope) {
    dailyKcal = loggedIntake; source = 'logged_intake_with_clinician_bounds';
  }
  let adjustmentReason = mode === 'hold' ? p.goal === 'lose' ? 'Hold intake is selected; the recorded budget is retained without a trend-based reduction.' : 'The selected goal retains its recorded budget; weight-loss intensity does not change a maintenance or weight-gain plan.' : 'No calorie change is proposed; the entered budget is retained.';
  let changePercent = 0;
  let adjustmentWithinBounds = true;
  const unsafeLoss = [trend, intakeTrend, recentSafetyTrend].some(candidate => candidate.spanDays >= 7 && candidate.weighInDays >= (candidate === recentSafetyTrend ? 3 : 2) &&
    candidate.residualPercent <= POLICY.maximumTrendResidualPercent && candidate.lossPercentPerWeek > POLICY.lossRangePercentPerWeek[1]);
  const unplannedLoss = p.goal === 'maintain' && trend.eligible && trend.lossPercentPerWeek > 0.5;
  if (unsafeLoss) {
    need('veterinarian.dailyKcal', 'Weight is falling faster than 2% per week. Recheck the weight and review intake and health with the veterinarian before using a new plan.', true, true);
    warn('RAPID_WEIGHT_LOSS', 'The observed loss exceeds the AAHA feline monitoring range. Do not reduce calories further.', ['aaha-followup']);
  }
  if (unplannedLoss && !unsafeLoss) {
    need('veterinarian.dailyKcal', 'Weight is falling despite a maintenance goal. Review the unexpected change and current intake with the veterinarian.', true, true);
    warn('UNPLANNED_WEIGHT_LOSS', 'Unexpected weight change warrants nutritional and health assessment; a weight-loss range is not a maintenance target.', ['wsava-assessment']);
  }
  const abovePreferredRange = p.goal === 'lose' && mode !== 'hold' && intakeTrend.eligible && intakeTrend.lossPercentPerWeek > strategy.preferredLossRangePercentPerWeek[1];
  if (abovePreferredRange && !unsafeLoss) {
    adjustmentWithinBounds = false;
    adjustmentReason = `Loss is above the ${strategy.label.toLowerCase()} review preference. Keep the recorded amount while reviewing the trend and plan; do not reduce it further.`;
    warn('ABOVE_PREFERRED_LOSS', `The observed loss is above this mode’s ${strategy.preferredLossRangePercentPerWeek.join('–')}% weekly review preference. This narrower preference is product policy, not a diagnosis or a universal clinical target.`, ['aaha-followup']);
  }
  if (p.goal === 'lose' && mode !== 'hold' && eligible && !unsafeLoss && !abovePreferredRange && !needsData.some(item => item.blocking) && targetWeightKg !== null && currentWeightKg > targetWeightKg && bcsValid && p.bcs > 5) {
    const authorized = !clinicianRequired || (vetBudget && vetTarget && vet.allowTrendAdjustment === true && minimum);
    const mayAdjustVet = !vetBudget || (vet.allowTrendAdjustment === true && minimum);
    if (vetBudget && vet.allowTrendAdjustment === true && !minimum) need('veterinarian.minDailyKcal', 'Add the clinician’s minimum intake before enabling trend-based changes; the prescribed calorie budget is retained.', false, true);
    if (authorized && mayAdjustVet && intakeTrend.lossPercentPerWeek < strategy.preferredLossRangePercentPerWeek[0]) {
      let proposal = loggedIntake * (1 - strategy.maximumPercentPerReview / 100);
      if (minimumEnvelope !== null) proposal = Math.max(proposal, minimumEnvelope);
      if (maximumEnvelope !== null && (loggedIntake < minimumEnvelope || loggedIntake > maximumEnvelope)) {
        adjustmentWithinBounds = false;
        adjustmentReason = 'The logged intake falls outside the clinician-budget adjustment envelope; review it before adjusting.';
        need('intake.dailyKcal', 'Reconcile logged intake with the clinician’s calorie budget before adjusting it.', false, true);
      } else if (!vetBudget && referenceRer !== null && proposal <= referenceRer) {
        adjustmentWithinBounds = false;
        adjustmentReason = 'Further restriction needs a clinician-established budget and diet review.';
        need('veterinarian.dailyKcal', 'The next reduction would reach or fall below target-weight RER. Ask the veterinarian to assess nutrient adequacy and set the calorie budget before further restriction.', false, true);
        warn('RESTRICTION_REVIEW', 'RER is a reference calculation, not a guaranteed safe minimum. Nutrient adequacy matters during restriction.', ['aaha-diet']);
      } else {
        dailyKcal = proposal; source = 'trend_adjusted_proposal';
        changePercent = (proposal / loggedIntake - 1) * 100;
        if (changePercent >= 0) adjustmentWithinBounds = false;
        adjustmentReason = changePercent < 0 ? `Loss is below this mode’s review range after at least ${strategy.minimumDaysBetweenChanges} days at the recorded intake; a reduction of at most ${strategy.maximumPercentPerReview}% is proposed for review.` : 'The clinician’s adjustment boundary has been reached; retain intake and review further changes.';
      }
    } else if (intakeTrend.lossPercentPerWeek >= strategy.preferredLossRangePercentPerWeek[0] && intakeTrend.lossPercentPerWeek <= strategy.preferredLossRangePercentPerWeek[1]) adjustmentReason = 'The observed loss is within this mode’s review range; retain the recorded intake.';
    else if (!authorized || !mayAdjustVet) adjustmentReason = 'The clinician’s calorie budget remains fixed; trend-based changes have not been authorized with a minimum intake.';
  }
  if (minimum && dailyKcal !== null && dailyKcal < minimum) need('veterinarian.minDailyKcal', 'The proposed intake is below the clinician’s recorded minimum. Resolve the budget before using a plan.', true, true);
  if (!vetBudget && dailyKcal !== null && referenceRer && dailyKcal <= referenceRer) {
    need('veterinarian.dailyKcal', 'The entered intake is at or below target-weight RER. Obtain a clinician-established calorie budget and diet review before using this restricted plan.', true, true);
  }
  if (vetBudget && referenceRer && vetBudget < referenceRer * 0.6) warn('SPECIALIST_REVIEW', 'The clinician-entered budget is below 60% of target-weight RER. AAHA’s 2014 protocol calls for nutritionist consultation at this level; verify that the treating team is supervising it. This threshold is not a universal safe intake floor.', ['aaha-followup']);
  if (vetBudget && referenceRer && vetBudget <= referenceRer && food.therapeuticWeightLoss !== true) warn('DIET_NUTRIENT_REVIEW', 'Confirm that the treating team has reviewed nutrient adequacy at this calorie level. Keep any prescribed medical diet; this calculator does not select or replace it.', ['aaha-diet']);
  if (health.reducedAppetite === true || unsafeLoss || unplannedLoss || (clinicianRequired && (!vetBudget || !vetTarget))) { dailyKcal = null; source = null; }
  const wet = nonnegative(food.wetKcalPerDay) ? food.wetKcalPerDay : null;
  const treats = nonnegative(food.treatsKcalPerDay) ? food.treatsKcalPerDay : null;
  if (wet === null) need('food.wetKcalPerDay', 'Enter daily wet-food calories, including an explicit 0 if none is offered.');
  if (treats === null) need('food.treatsKcalPerDay', 'Enter treat and other-food calories, including an explicit 0 if none is offered.');
  const extras = wet === null || treats === null ? null : wet + treats;
  let dryKcal = dailyKcal === null || extras === null ? null : dailyKcal - extras;
  if (dryKcal !== null && dryKcal < 0) { need('food.wetKcalPerDay', 'Wet food and treats already exceed the daily calorie budget. Reconcile those amounts before adding dry food.'); dryKcal = null; }
  if (treats !== null && dailyKcal !== null && treats > dailyKcal * 0.1) warn('TREAT_ALLOWANCE', 'Treats and other incomplete foods exceed 10% of the daily calorie budget; review nutrient balance with the veterinary team.', ['aaha-2021']);
  const density = positive(food.dryKcalPerGram) && food.dryKcalPerGram <= 10 ? food.dryKcalPerGram : null;
  if (dryKcal !== 0 && !density) need('food.dryKcalPerGram', 'Enter the food manufacturer’s kcal per gram. Divide kcal/kg by 1000; do not substitute kcal per cup.');
  if (dryKcal !== 0 && !calibration.ready) need('calibration.gramsPerPortion', calibration.gramsPerPortion === null ? 'Weigh dispensed food to enter measured grams per feeder portion, or add weighed sample batches.' : 'Repeat portion calibration; the sample variation is greater than 10%.');
  if (calibration.ready && calibration.sampleCount < 3) warn('CALIBRATION_SAMPLES', 'Repeat several weighed dispensing samples with this food to check the entered grams per portion. The 10% variation check is a product quality rule, not a clinical threshold.');
  const count = Number.isInteger(meals.count) && meals.count >= 1 && meals.count <= POLICY.maxMeals ? meals.count : null;
  const maxPortions = meals.maxPortionsPerMeal === undefined ? POLICY.maxPortionsPerMeal : Number.isInteger(meals.maxPortionsPerMeal) && meals.maxPortionsPerMeal >= 1 && meals.maxPortionsPerMeal <= POLICY.maxPortionsPerMeal ? meals.maxPortionsPerMeal : null;
  if (!count) need('meals.count', 'Choose 1–10 feeder meals per day. Meal frequency divides the daily amount; it does not increase calories.');
  if (!maxPortions) need('meals.maxPortionsPerMeal', 'Use the feeder’s verified whole-portion limit, from 1 to 48.');
  const timing = mealTiming(meals, count, need), { times } = timing;
  let schedule = null;
  if (dryKcal !== null && density && calibration.ready && count && maxPortions && times) {
    const portionGrams = calibration.gramsPerPortion, portionKcal = portionGrams * density;
    const exactPortions = dryKcal / portionKcal, totalPortions = Math.floor(exactPortions + 1e-9);
    if (totalPortions > 0 && totalPortions < count) need('meals.count', `This budget supports only ${totalPortions} whole feeder portion(s). Choose no more than ${totalPortions} feeder meals, or plan additional weighed meals separately.`);
    else if (totalPortions > count * maxPortions) need('meals.count', 'The dry-food amount exceeds the selected meal count and portion limit. Review the units and meal count.');
    else {
      const topUpKcal = Math.max(0, dryKcal - totalPortions * portionKcal);
      const distribution = portionDistribution(totalPortions, count, timing.distribution);
      const active = totalPortions === 0 ? [] : times.map((time, index) => {
        const portions = distribution[index];
        return { time, portions, grams: round(portions * portionGrams, 3), kcal: round(portions * portionKcal, 2) };
      });
      schedule = { meals: active, requestedMealCount: count, mealCount: active.length, totalPortions,
        grams: round(totalPortions * portionGrams, 3), kcal: round(totalPortions * portionKcal, 2),
        desiredDryGrams: round(dryKcal / density, 3), exactPortions: round(exactPortions, 4),
        manualTopUpGrams: round(topUpKcal / density, 3), manualTopUpKcal: round(topUpKcal, 2),
        requiresManualTopUp: topUpKcal > 0.01, totalDailyKcalWithExtrasAndTopUp: round(dailyKcal, 2),
        timingMode: timing.timingMode, windowStart: timing.windowStart, windowEnd: timing.windowEnd, distribution: timing.distribution,
        timeBasis: 'Device-local clock; verify timezone when reviewing the feeder schedule.',
        reviewRequired: true, automaticWrites: false };
      if (schedule.requiresManualTopUp) warn('MEASURED_TOP_UP', `Whole feeder portions leave ${schedule.manualTopUpGrams} g (${schedule.manualTopUpKcal} kcal) to weigh and offer separately each day. Omitting this top-up would undershoot the plan.`);
    }
  } else if (dryKcal === 0) schedule = { meals: [], requestedMealCount: count, mealCount: 0, totalPortions: 0, grams: 0, kcal: 0,
    desiredDryGrams: 0, exactPortions: 0, manualTopUpGrams: 0, manualTopUpKcal: 0, requiresManualTopUp: false,
    totalDailyKcalWithExtrasAndTopUp: round(dailyKcal, 2), reviewRequired: true, automaticWrites: false,
    timingMode: timing.timingMode, windowStart: timing.windowStart, windowEnd: timing.windowEnd, distribution: timing.distribution,
    timeBasis: 'No dry-food allocation remains; this is not an instruction to delete existing feeder schedules.' };
  const blocked = needsData.some(item => item.blocking);
  const clinicalAdjustmentAllowed = (!clinicianRequired || (vetBudget !== null && vetTarget !== null && vet.allowTrendAdjustment === true && minimum !== null)) &&
    (vetBudget === null || (vet.allowTrendAdjustment === true && minimum !== null));
  const adjustmentAllowed = mode !== 'hold' && eligible && adjustmentWithinBounds && !blocked && !unsafeLoss && !unplannedLoss && p.goal === 'lose' &&
    targetWeightKg !== null && currentWeightKg > targetWeightKg && p.bcs > 5 && clinicalAdjustmentAllowed;
  if (blocked) schedule = null;
  const heldReasons = [];
  const held = reason => { if (!heldReasons.includes(reason)) heldReasons.push(reason); };
  if (mode === 'hold') held(adjustmentReason);
  if (!adjustmentAllowed) {
    for (const item of needsData) held(item.message);
    if ((clinicianRequired || vetBudget) && (vet.allowTrendAdjustment !== true || !minimum)) held('The clinician budget is fixed until trend adjustments are explicitly allowed and a clinician minimum is recorded.');
    if (!adjustmentWithinBounds) held(adjustmentReason);
    if (p.goal === 'lose' && bcsValid && p.bcs <= 5) held('A loss adjustment requires body condition above 5/9 and review of the weight-loss goal.');
    if (!heldReasons.length) held(adjustmentReason);
  }
  if (!adjustmentAllowed && heldReasons.length && mode !== 'hold' && changePercent === 0) adjustmentReason = heldReasons[0];
  const trendStart = timestamp(intakeTrend.start);
  const reviewNotBefore = mode !== 'hold' && hasPeriod && trendStart !== null
    ? Math.max(baselineSince, trendStart) + strategy.minimumDaysBetweenChanges * DAY : null;
  // A future calendar date is conditional on fresh, consistent readings; it is not a promise of eligibility.
  const nextReviewAt = mode === 'hold' || blocked || !clinicalAdjustmentAllowed || !adjustmentWithinBounds || !hasPeriod || reviewNotBefore === null || p.bcs <= 5 ? null
    : adjustmentAllowed ? iso(clock) : reviewNotBefore > clock ? iso(reviewNotBefore) : null;
  const reviewStatus = mode === 'hold' ? 'fixed' : adjustmentAllowed ? 'eligible' : nextReviewAt ? 'waiting' : 'held';
  const dietStrategy = { requestedMode, mode, label: strategy.label, eligible: adjustmentAllowed,
    maximumPercentPerReview: strategy.maximumPercentPerReview, minimumDaysBetweenChanges: strategy.minimumDaysBetweenChanges,
    preferredLossRangePercentPerWeek: strategy.preferredLossRangePercentPerWeek ? [...strategy.preferredLossRangePercentPerWeek] : null,
    clinicalReferenceLossRangePercentPerWeek: [...POLICY.lossRangePercentPerWeek],
    clinicianContextRequired: clinicianRequired, clinicianAdjustmentAuthorized: Boolean(vetBudget && vetTarget && vet.allowTrendAdjustment === true && minimum),
    effectiveCalorieBounds: { minimumDailyKcal: vetBudget ? vet.allowTrendAdjustment === true && minimum ? minimumEnvelope : vetBudget : null,
      maximumDailyKcal: vetBudget ? vet.allowTrendAdjustment === true && minimum ? maximumEnvelope : vetBudget : null, referenceRerRequiresReview: vetBudget === null },
    stableIntakeDays: round(stableDays, 1), nextReviewAt, reviewNotBeforeAt: iso(reviewNotBefore),
    reviewDateIsConditional: true, reviewStatus, heldReasons,
    policyNote: 'Intensity controls the maximum proposed step and observation interval. These are product review bounds, not a prescribed rate of loss or evidence that a cat is healthy.' };
  explanations.push('Body dimensions are recorded for comparison only. Chest, abdomen, body length, and hindlimb measurements do not determine an ideal body weight in this model.');
  explanations.push('The calorie budget covers all food: dry food, wet food, treats, and other extras. Dispensing history alone does not establish food actually eaten.');
  explanations.push('Litter-box weight readings can support the trend only after identity and units are confirmed. Visit frequency, visit time, and stool reports do not raise or lower the calorie budget.');
  explanations.push(adjustmentReason);
  explanations.push('Automatic calibration updates a recommendation only. No feeder command, portion change, or schedule write occurs.');
  return { schemaVersion: 2, checkedAt: nowMs === null ? null : iso(nowMs),
    status: blocked ? needsData.some(item => item.blocking && item.clinician) ? 'needs_clinician' : 'needs_data' : 'ready',
    ready: !blocked && dailyKcal !== null && schedule !== null,
    readiness: { calorieBudget: dailyKcal !== null, portionCalibration: calibration.ready, mealSchedule: !blocked && schedule !== null, trendAdjustment: adjustmentAllowed },
    needsData, warnings, explanations, dietStrategy,
    recalculation: { automatic: true, scope: 'recommendation_only', hardwareWrites: false,
      basis: ['accepted_weight_history', 'recorded_intake', 'clinical_bounds', 'diet_mode', 'food_calibration', 'meal_preferences'],
      bathroomVisitsAffectCalories: false, bodyDimensionsDetermineTarget: false,
      note: 'Recomputed from the latest accepted measurements and settings when the plan is requested. No physical schedule is changed.' },
    calories: { dailyKcal: round(dailyKcal, 2), source, enteredVeterinarianDailyKcal: vetBudget, loggedIntakeDailyKcal: loggedIntake,
      referenceRerKcal: round(referenceRer, 1), referenceWeightKg, maintenanceEstimateRange,
      referenceNote: 'RER and maintenance ranges are estimates for context, not a prescribed calorie budget or a universal safe minimum.',
      clinicianMinimumKcal: minimum, wetKcalPerDay: wet, treatsKcalPerDay: treats, dryKcalPerDay: round(dryKcal, 2),
      adjustment: { dataEligible: eligible, allowed: adjustmentAllowed, percent: dailyKcal === null ? null : round(changePercent, 3),
        maximumPercentPerReview: strategy.maximumPercentPerReview, minimumDaysBetweenChanges: strategy.minimumDaysBetweenChanges,
        nextReviewAt, heldReasons, reason: adjustmentReason } },
    currentWeightKg, targetWeightKg, targetSource: vetTarget ? 'veterinarian' : workingTarget ? 'working_target' : null,
    trend: { ...trend, currentIntakePeriod: intakeTrend, recentSafetyPeriod: recentSafetyTrend }, portionCalibration: { ...calibration, kcalPerPortion: density && calibration.gramsPerPortion ? round(density * calibration.gramsPerPortion, 4) : null },
    schedule, measurements: { acceptedWeightRows: normalized.acceptedWeightRows, excludedWeightRows: normalized.excludedWeightRows,
      latestWeightAt: latest ? iso(latest.atMs) : null, body: normalized.body, latestBody: normalized.body.at(-1) ?? null,
      bodyDimensionsDetermineTarget: false },
    policy: { ...POLICY, changeIntervalDays: strategy.minimumDaysBetweenChanges, maximumChangeFraction: strategy.maximumPercentPerReview / 100,
      lossRangePercentPerWeek: [...POLICY.lossRangePercentPerWeek] },
    sources: DIET_SOURCES.map(source => ({ ...source })) };
}
