import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateDietPlan } from '../lib/diet.mjs';

const NOW = Date.parse('2026-12-02T12:00:00Z'), DAY = 86_400_000;
const at = daysAgo => new Date(NOW - daysAgo * DAY).toISOString();
function profile() {
  return { id: 'synthetic-cat', name: 'Example', ageMonths: 48, neutered: true, activity: 'low', bcs: 7,
    goal: 'lose', targetWeightKg: 5, muscleCondition: 'normal',
    health: { medicalHistory: false, urinaryHistory: false, reducedAppetite: false, pregnantOrLactating: false },
    veterinarian: {}, food: { dryKcalPerGram: 4, wetKcalPerDay: 40, treatsKcalPerDay: 10, therapeuticWeightLoss: false },
    calibration: { gramsPerPortion: 5 }, intake: { dailyKcal: 300, since: at(28), changedAt: at(28) },
    meals: { count: 4, times: ['04:00', '12:00', '16:00', '20:00'], maxPortionsPerMeal: 48 } };
}
const weights = (values = [6, 6, 6], days = [28, 14, 0]) => values.map((weightKg, index) => ({ catId: 'synthetic-cat', weightKg, measuredAt: at(days[index]), source: 'manual' }));
const calculate = (p = profile(), readings = weights()) => calculateDietPlan(p, readings, NOW);

test('a complete stable baseline produces a bounded recommendation and balanced whole portions with an explicit remainder', () => {
  const plan = calculate();
  assert.equal(plan.ready, true); assert.equal(plan.status, 'ready');
  assert.equal(plan.calories.dailyKcal, 285); assert.equal(plan.calories.adjustment.percent, -5);
  assert.equal(plan.calories.dryKcalPerDay, 235);
  assert.deepEqual(plan.schedule.meals.map(meal => meal.portions), [3, 3, 3, 2]);
  assert.equal(plan.schedule.totalPortions, 11);
  assert.equal(plan.schedule.manualTopUpGrams, 3.75); assert.equal(plan.schedule.manualTopUpKcal, 15);
  assert.equal(plan.schedule.totalDailyKcalWithExtrasAndTopUp, 285);
  assert.equal(plan.schedule.automaticWrites, false); assert.equal(plan.schedule.reviewRequired, true);
  assert.ok(plan.warnings.some(warning => warning.code === 'MEASURED_TOP_UP'));
});

test('missing inputs remain actionable unknowns rather than a fabricated calorie target or zero schedule', () => {
  const plan = calculateDietPlan({}, [], NOW);
  assert.equal(plan.ready, false); assert.equal(plan.calories.dailyKcal, null); assert.equal(plan.schedule, null);
  for (const field of ['ageMonths', 'bcs', 'measurements.weights', 'food.wetKcalPerDay', 'food.treatsKcalPerDay', 'calibration.gramsPerPortion']) assert.ok(plan.needsData.some(item => item.field === field));
  const p = profile(); delete p.intake.dailyKcal;
  const noIntake = calculate(p);
  assert.equal(noIntake.calories.dailyKcal, null);
  assert.ok(noIntake.calories.maintenanceEstimateRange.every(Number.isFinite));
  assert.equal(noIntake.ready, false);
});

test('medical and urinary history require clinician calories and target, with fixed-budget translation available', () => {
  for (const flag of ['medicalHistory', 'urinaryHistory']) {
    const p = profile(); p.health[flag] = true;
    const missing = calculate(p);
    assert.equal(missing.status, 'needs_clinician'); assert.equal(missing.calories.dailyKcal, null);
    assert.ok(missing.needsData.some(item => item.field === 'veterinarian.targetWeightKg'));
    p.veterinarian = { dailyKcal: 260, targetWeightKg: 5, allowTrendAdjustment: false };
    const fixed = calculate(p);
    assert.equal(fixed.ready, true); assert.equal(fixed.calories.dailyKcal, 260);
    assert.equal(fixed.readiness.trendAdjustment, false);
    assert.equal(fixed.calories.adjustment.percent, 0);
  }
});

test('clinician-authorized trend recommendations respect minimum and do not compound before another observation period', () => {
  const p = profile(); p.health.urinaryHistory = true;
  p.veterinarian = { dailyKcal: 300, targetWeightKg: 5, minDailyKcal: 290, allowTrendAdjustment: true };
  const first = calculate(p);
  assert.equal(first.calories.dailyKcal, 290);
  assert.ok(first.calories.adjustment.percent >= -5);
  p.intake = { dailyKcal: 290, since: at(2), changedAt: at(2) };
  const held = calculate(p);
  assert.equal(held.calories.dailyKcal, 290); assert.equal(held.calories.adjustment.percent, 0);
  assert.equal(held.readiness.trendAdjustment, false);
  assert.ok(held.needsData.some(item => item.field === 'intake.changedAt' && !item.blocking));
});

test('unknown clinician minimum cannot enable medical trend changes, but does not hide a fixed prescription', () => {
  const p = profile(); p.health.urinaryHistory = true;
  p.veterinarian = { dailyKcal: 300, targetWeightKg: 5, allowTrendAdjustment: true };
  const plan = calculate(p);
  assert.equal(plan.calories.dailyKcal, 300); assert.equal(plan.calories.clinicianMinimumKcal, null);
  assert.equal(plan.readiness.trendAdjustment, false); assert.equal(plan.ready, true);
  assert.ok(plan.needsData.some(item => item.field === 'veterinarian.minDailyKcal'));
});

test('a sufficient in-range loss is held; rapid loss and reduced appetite block a new diet proposal', () => {
  const onTrack = calculate(profile(), weights([6, 5.91, 5.82]));
  assert.equal(onTrack.trend.lossPercentPerWeek, 0.75); assert.equal(onTrack.calories.dailyKcal, 300);
  const rapid = calculate(profile(), weights([6, 5.7, 5.4], [14, 7, 0]));
  assert.equal(rapid.status, 'needs_clinician'); assert.equal(rapid.calories.dailyKcal, null); assert.equal(rapid.schedule, null);
  const p = profile(); p.health.reducedAppetite = true; p.veterinarian = { dailyKcal: 300, targetWeightKg: 5 };
  assert.equal(calculate(p).ready, false); assert.equal(calculate(p).calories.dailyKcal, null);
  p.health.reducedAppetite = false; p.intake.changedAt = at(1);
  assert.equal(calculate(p, weights([6, 5.7, 5.4], [14, 7, 0])).status, 'needs_clinician');
});

test('incomplete health screening never produces a new calorie reduction', () => {
  const p = profile(); delete p.health.medicalHistory;
  const plan = calculate(p);
  assert.equal(plan.ready, false); assert.equal(plan.calories.dailyKcal, 300);
  assert.equal(plan.calories.adjustment.percent, 0); assert.equal(plan.schedule, null);
});

test('short, noisy, and invalid-date histories cannot cause a reduction', () => {
  for (const readings of [weights([6, 6, 6], [7, 3, 0]), weights([6, 9, 6], [28, 14, 0])]) {
    const plan = calculate(profile(), readings);
    assert.equal(plan.calories.dailyKcal, 300); assert.equal(plan.readiness.trendAdjustment, false);
  }
  const p = profile(); p.intake.changedAt = 'not-a-date';
  assert.equal(calculate(p).calories.dailyKcal, 300); assert.equal(calculate(p).readiness.trendAdjustment, false);
  const stale = calculate(profile(), weights([6, 6, 6], [56, 42, 28]));
  assert.equal(stale.ready, false); assert.equal(stale.schedule, null);
});

test('RER is not an invented safe floor, and restrictive intake needs clinical context', () => {
  const p = profile(); p.intake.dailyKcal = 240;
  const boundary = calculate(p);
  assert.equal(boundary.calories.dailyKcal, 240); assert.equal(boundary.calories.adjustment.percent, 0);
  assert.ok(boundary.warnings.some(warning => warning.code === 'RESTRICTION_REVIEW'));
  p.intake.dailyKcal = 200;
  assert.equal(calculate(p).status, 'needs_clinician'); assert.equal(calculate(p).schedule, null);
  p.veterinarian = { dailyKcal: 130, targetWeightKg: 5 }; p.meals = { count: 2 };
  const prescribed = calculate(p);
  assert.equal(prescribed.calories.dailyKcal, 130);
  assert.ok(prescribed.warnings.some(warning => warning.code === 'SPECIALIST_REVIEW'));
  assert.equal(prescribed.calories.clinicianMinimumKcal, null);
});

test('wet food and treats are counted once; missing extras or excessive extras never become negative dry rations', () => {
  const p = profile(); p.veterinarian = { dailyKcal: 260, targetWeightKg: 5 };
  p.food.wetKcalPerDay = null;
  assert.equal(calculate(p).schedule, null); assert.equal(calculate(p).calories.dryKcalPerDay, null);
  p.food.wetKcalPerDay = 300;
  assert.equal(calculate(p).calories.dryKcalPerDay, null); assert.equal(calculate(p).ready, false);
  p.food = { dryKcalPerGram: 4, wetKcalPerDay: 0, treatsKcalPerDay: 0 };
  assert.equal(calculate(p).calories.dryKcalPerDay, 260);
});

test('weighed batches use mass per dispensed portion and inconsistent samples block device allocation', () => {
  const p = profile(); p.calibration = { samples: [{ portions: 1, grams: 5 }, { portions: 2, grams: 10 }, { portions: 3, grams: 15 }] };
  const measured = calculate(p);
  assert.equal(measured.portionCalibration.gramsPerPortion, 5); assert.equal(measured.portionCalibration.kcalPerPortion, 20);
  p.calibration = { samples: [{ portions: 1, grams: 5 }, { portions: 1, grams: 10 }] };
  assert.equal(calculate(p).portionCalibration.ready, false); assert.equal(calculate(p).schedule, null);
  p.calibration = {};
  assert.equal(calculate(p).portionCalibration.gramsPerPortion, null);
});

test('body dimensions are preserved but do not infer target weight or alter calories', () => {
  const p = profile();
  p.body = { measuredAt: at(0), chestCm: 38, abdomenCm: 42, bodyLengthCm: 40, hindlimbCm: 18 };
  const withBody = calculate(p), withoutBody = calculate();
  assert.equal(withBody.calories.dailyKcal, withoutBody.calories.dailyKcal);
  assert.equal(withBody.measurements.latestBody.chestCm, 38);
  assert.equal(withBody.measurements.bodyDimensionsDetermineTarget, false);
  delete p.targetWeightKg;
  assert.equal(calculate(p).targetWeightKg, null); assert.equal(calculate(p).ready, false);
});

test('unassigned/raw vendor weights and stool or eating-event counts do not establish body mass or calories', () => {
  const readings = [...weights(), { kg: 9, at: at(0), source: 'litterbox', confirmed: false }, { weight: 9, measuredAt: at(0), source: 'vendor' }];
  const plan = calculate(profile(), readings);
  assert.equal(plan.currentWeightKg, 6); assert.equal(plan.calories.dailyKcal, 285);
  const events = { weights: weights().map(row => ({ kg: row.weightKg, at: row.measuredAt, source: 'scale' })), stoolCount: 50, eatingSeconds: 4000 };
  assert.equal(calculateDietPlan(profile(), events, NOW).calories.dailyKcal, 285);
});

test('meal count changes distribution only and every actual meal respects integer device limits', () => {
  const p = profile(); p.meals = { count: 3, maxPortionsPerMeal: 4 };
  const plan = calculate(p);
  assert.equal(plan.calories.dailyKcal, 285); assert.deepEqual(plan.schedule.meals.map(meal => meal.portions), [4, 4, 3]);
  assert.ok(plan.schedule.meals.every(meal => Number.isInteger(meal.portions) && meal.portions >= 1 && meal.portions <= 4));
  p.meals.maxPortionsPerMeal = 3; assert.equal(calculate(p).schedule, null);
  p.meals = { count: 4, times: ['12:00', '12:00', '16:00', '20:00'] }; assert.equal(calculate(p).ready, false);
});

test('juvenile, muscle-loss, and weight-gain profiles cannot use a generic adult recommendation', () => {
  for (const change of [{ ageMonths: 6 }, { muscleCondition: 'mild_loss' }, { goal: 'gain', targetWeightKg: 7 }, { bcs: 3 }]) {
    const plan = calculate({ ...profile(), ...change });
    assert.equal(plan.status, 'needs_clinician'); assert.equal(plan.calories.dailyKcal, null);
  }
});

test('validator aliases, nulls and invalid numeric/date inputs are handled without mutating inputs or producing NaN', () => {
  const p = profile(); p.goal = 'weight_loss'; p.activity = 'inactive';
  const before = structuredClone(p), readings = weights(), savedReadings = structuredClone(readings);
  assert.equal(calculate(p, readings).calories.dailyKcal, 285);
  assert.deepEqual(p, before); assert.deepEqual(readings, savedReadings);
  p.bcs = 5.5; p.food.dryKcalPerGram = NaN; p.calibration.gramsPerPortion = null;
  const invalid = calculate(p, [{ weightKg: 6, measuredAt: '2026-02-30', source: 'manual' }]);
  assert.equal(invalid.ready, false); assert.equal(invalid.currentWeightKg, null);
  assert.ok(!JSON.stringify(invalid).includes('NaN'));
  assert.equal(calculateDietPlan(p, readings, 'invalid').checkedAt, null);
});

test('intensity changes the proposed step and observation interval without changing calories from meal frequency', () => {
  const p = profile(); p.diet = { mode: 'gentle' };
  const gentle = calculate(p);
  assert.equal(gentle.calories.dailyKcal, 292.5);
  assert.equal(gentle.calories.adjustment.percent, -2.5);
  assert.equal(gentle.dietStrategy.minimumDaysBetweenChanges, 21);
  assert.deepEqual(gentle.dietStrategy.preferredLossRangePercentPerWeek, [0.5, 1]);
  assert.equal(gentle.dietStrategy.reviewStatus, 'eligible');
  assert.equal(gentle.dietStrategy.nextReviewAt, at(0));
  assert.equal(gentle.recalculation.scope, 'recommendation_only');
  assert.equal(gentle.recalculation.hardwareWrites, false);
  p.meals = { count: 3, timingMode: 'window', windowStart: '06:00', windowEnd: '22:00' };
  const moreSpacing = calculate(p);
  assert.equal(moreSpacing.calories.dailyKcal, gentle.calories.dailyKcal);
  assert.equal(moreSpacing.schedule.totalDailyKcalWithExtrasAndTopUp, gentle.schedule.totalDailyKcalWithExtrasAndTopUp);
});

test('gentle review dates require both a stable intake period and enough observed weight days', () => {
  const p = profile(); p.diet = { mode: 'gentle' };
  p.intake = { dailyKcal: 300, since: at(14), changedAt: at(14) };
  const waiting = calculate(p, weights([6, 6, 6], [14, 7, 0]));
  assert.equal(waiting.calories.dailyKcal, 300);
  assert.equal(waiting.readiness.trendAdjustment, false);
  assert.equal(waiting.dietStrategy.nextReviewAt, at(-7));
  assert.equal(waiting.dietStrategy.reviewStatus, 'waiting');
  assert.ok(waiting.dietStrategy.heldReasons.some(reason => reason.includes('21 days')));
  const oneDay = calculate(p, weights([6], [0]));
  assert.equal(oneDay.dietStrategy.nextReviewAt, at(-21));
  assert.equal(oneDay.dietStrategy.reviewDateIsConditional, true);
  p.intake.since = at(28); p.intake.changedAt = at(28);
  const tooFew = calculate(p, weights([6, 6], [28, 0]));
  assert.equal(tooFew.dietStrategy.nextReviewAt, null);
  assert.equal(tooFew.dietStrategy.reviewStatus, 'held');
  assert.ok(tooFew.dietStrategy.heldReasons.some(reason => reason.includes('three different days')));
});

test('hold, maintenance, and medical modes cannot bypass clinical or weight-loss eligibility', () => {
  const p = profile(); p.diet = { mode: 'hold' };
  const hold = calculate(p);
  assert.equal(hold.calories.dailyKcal, 300); assert.equal(hold.calories.adjustment.percent, 0);
  assert.equal(hold.dietStrategy.maximumPercentPerReview, 0);
  assert.equal(hold.dietStrategy.reviewStatus, 'fixed'); assert.equal(hold.dietStrategy.nextReviewAt, null);
  for (const mode of ['hold', 'gentle', 'standard', 'clinician']) {
    p.diet.mode = mode; p.health.urinaryHistory = true;
    const missingClinical = calculate(p);
    assert.equal(missingClinical.status, 'needs_clinician'); assert.equal(missingClinical.schedule, null);
    assert.equal(missingClinical.calories.dailyKcal, null);
  }
  p.health.urinaryHistory = false; p.diet.mode = 'standard'; p.goal = 'maintain';
  const maintenance = calculate(p);
  assert.equal(maintenance.dietStrategy.mode, 'hold'); assert.equal(maintenance.dietStrategy.requestedMode, 'standard');
  assert.equal(maintenance.calories.dailyKcal, 300); assert.equal(maintenance.readiness.trendAdjustment, false);
  p.goal = 'lose'; p.diet.mode = 'clinician';
  assert.equal(calculate(p).status, 'needs_clinician');
  p.veterinarian = { dailyKcal: 300, targetWeightKg: 5, allowTrendAdjustment: false };
  const fixed = calculate(p);
  assert.equal(fixed.ready, true); assert.equal(fixed.dietStrategy.eligible, false);
  assert.deepEqual(fixed.dietStrategy.effectiveCalorieBounds, { minimumDailyKcal: 300, maximumDailyKcal: 300, referenceRerRequiresReview: false });
  assert.ok(fixed.dietStrategy.heldReasons.some(reason => reason.includes('explicitly allowed')));
  p.veterinarian.minDailyKcal = 290; p.veterinarian.allowTrendAdjustment = true;
  const authorized = calculate(p);
  assert.equal(authorized.calories.dailyKcal, 290); assert.equal(authorized.dietStrategy.eligible, true);
});

test('loss above a preset preference holds intake without labeling the cat healthy or increasing intensity', () => {
  const readings = weights([6, 5.85, 5.7]); // 1.25%/week, below the clinical 2% reference ceiling.
  const p = profile(); p.diet = { mode: 'standard' };
  const plan = calculate(p, readings);
  assert.equal(plan.calories.dailyKcal, 300); assert.equal(plan.calories.adjustment.percent, 0);
  assert.equal(plan.dietStrategy.eligible, false); assert.equal(plan.dietStrategy.reviewStatus, 'held');
  assert.ok(plan.warnings.some(warning => warning.code === 'ABOVE_PREFERRED_LOSS'));
  assert.equal(plan.status, 'ready');
  p.diet.mode = 'clinician'; p.veterinarian = { dailyKcal: 300, targetWeightKg: 5, minDailyKcal: 270, allowTrendAdjustment: true };
  const clinical = calculate(p, readings);
  assert.equal(clinical.calories.dailyKcal, 300); assert.equal(clinical.dietStrategy.eligible, true);
  assert.ok(!clinical.warnings.some(warning => warning.code === 'ABOVE_PREFERRED_LOSS'));
});

test('recent consistent rapid loss is detected even after an earlier plateau and a changed intake date', () => {
  const p = profile(); p.intake.changedAt = at(1);
  const readings = weights([6, 6, 6, 6, 6, 5.7, 5.4], [42, 35, 28, 21, 14, 7, 0]);
  const plan = calculate(p, readings);
  assert.equal(plan.trend.eligible, false);
  assert.equal(plan.trend.recentSafetyPeriod.lossPercentPerWeek, 5);
  assert.equal(plan.status, 'needs_clinician'); assert.equal(plan.calories.dailyKcal, null);
  assert.equal(plan.schedule, null); assert.equal(plan.dietStrategy.nextReviewAt, null);
});

test('meal windows cross midnight, honor selected timing mode, and keep remainder calories explicit', () => {
  const p = profile();
  p.meals = { count: 3, timingMode: 'window', windowStart: '22:00', windowEnd: '06:00', times: ['12:00'], distribution: 'later', maxPortionsPerMeal: 4 };
  const plan = calculate(p);
  assert.deepEqual(plan.schedule.meals.map(meal => meal.time), ['22:00', '02:00', '06:00']);
  assert.deepEqual(plan.schedule.meals.map(meal => meal.portions), [3, 4, 4]);
  assert.equal(plan.schedule.totalDailyKcalWithExtrasAndTopUp, 285);
  assert.equal(plan.schedule.manualTopUpKcal, 15);
  assert.equal(plan.schedule.timingMode, 'window');
  assert.equal(plan.schedule.windowStart, '22:00'); assert.equal(plan.schedule.windowEnd, '06:00');
  assert.equal(plan.schedule.automaticWrites, false);
  p.meals.distribution = 'earlier';
  assert.deepEqual(calculate(p).schedule.meals.map(meal => meal.portions), [4, 4, 3]);
  p.meals = { count: 4, timingMode: 'evenly_spaced', times: ['not-applied'] };
  assert.deepEqual(calculate(p).schedule.meals.map(meal => meal.time), ['00:00', '06:00', '12:00', '18:00']);
  p.meals = { count: 1, timingMode: 'window', windowStart: '08:00', windowEnd: '20:00' };
  assert.equal(calculate(p).schedule.meals[0].time, '08:00');
});

test('invalid mode, missing muscle assessment, and impossible meal windows never become a usable schedule', () => {
  const p = profile(); p.diet = { mode: 'extreme' };
  assert.equal(calculate(p).ready, false); assert.equal(calculate(p).schedule, null);
  p.diet.mode = 'gentle'; delete p.muscleCondition;
  assert.ok(calculate(p).needsData.some(need => need.field === 'muscleCondition' && need.blocking));
  p.muscleCondition = 'normal';
  for (const window of [{ windowStart: '08:00', windowEnd: '08:00' }, { windowStart: '08:00' }, { windowStart: '08:00', windowEnd: '08:01' }]) {
    p.meals = { count: 4, timingMode: 'window', ...window };
    assert.equal(calculate(p).schedule, null);
  }
  p.meals = { count: 4, times: null };
  assert.equal(calculate(p).schedule, null);
});
