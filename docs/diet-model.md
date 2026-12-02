# CatMonitor diet model

`lib/diet.mjs` exports the pure, browser-safe function:

```js
calculateDietPlan(profile, measurements, now = Date.now())
```

It produces a calorie/food allocation **for human review**. It has no network, persistence, timers, credentials, or feeder-control dependencies. Calling it repeatedly with the same arguments produces the same recommendation and never compounds a calorie change. It does not send food, modify a schedule, or decide that a cat is healthy.

## Inputs and units

Use JSON numbers, not numeric strings. Mass is kilograms for body weight and grams for food; energy is kcal; body dimensions are centimeters. Convert display units before calling the function. `now` accepts epoch milliseconds, an ISO date/time, or a `Date`. Omitting a value or using `null` keeps it unknown. In particular, unknown wet-food or treat calories are **not** assumed to be zero.

The application can save incomplete profiles. The result identifies the inputs still needed.

### Profile contract

```json
{
  "id": "example-cat",
  "name": "Example",
  "ageMonths": 48,
  "neutered": true,
  "activity": "low",
  "bcs": 7,
  "muscleCondition": "normal",
  "goal": "lose",
  "targetWeightKg": 5,
  "body": {
    "measuredAt": "2026-12-02T12:00:00Z",
    "chestCm": 38,
    "abdomenCm": 42,
    "bodyLengthCm": 40,
    "hindlimbCm": 18
  },
  "health": {
    "medicalHistory": true,
    "urinaryHistory": true,
    "reducedAppetite": false,
    "pregnantOrLactating": false
  },
  "veterinarian": {
    "dailyKcal": 260,
    "targetWeightKg": 5,
    "minDailyKcal": 240,
    "allowTrendAdjustment": false
  },
  "food": {
    "dryKcalPerGram": 4,
    "wetKcalPerDay": 40,
    "treatsKcalPerDay": 10,
    "therapeuticWeightLoss": false
  },
  "calibration": {
    "gramsPerPortion": 5,
    "samples": []
  },
  "intake": {
    "dailyKcal": 260,
    "since": "2026-11-04T12:00:00Z",
    "changedAt": "2026-11-04T12:00:00Z"
  },
  "meals": {
    "count": 4,
    "times": ["04:00", "12:00", "16:00", "20:00"],
    "maxPortionsPerMeal": 48
  }
}
```

These are synthetic examples, not clinical instructions for a particular cat.

| Field | Meaning |
| --- | --- |
| `ageMonths` | Actual age, including fractional months. Cats younger than 12 months require clinician context rather than an adult calculation. |
| `neutered` | Explicit boolean, retained as unknown if missing. |
| `activity` | `low`, `typical`, or `high`. Validator aliases `inactive`, `moderate`, and `active` normalize to those values. Activity does not generate an unverified exercise-calorie allowance. |
| `bcs` | Whole-number body condition score from 1 through 9, assessed separately from body weight. |
| `muscleCondition` | Optional `normal`, `mild_loss`, `moderate_loss`, or `severe_loss`. Reported muscle loss requires clinical context. |
| `goal` | `maintain`, `lose`, or `gain`. `weight_loss`, `loss`, and `weight_gain` aliases are accepted. A high body weight alone never selects weight loss. |
| `targetWeightKg` | Owner-entered **working target**, not an ideal mass diagnosed by CatMonitor. |
| `veterinarian.targetWeightKg` | Clinician-established target. It takes precedence over a working target. |
| `veterinarian.dailyKcal` | Entered clinical calorie budget. This is the primary budget when supplied. |
| `veterinarian.minDailyKcal` | A lower boundary actually set by the clinician. No default clinical minimum is fabricated. |
| `veterinarian.allowTrendAdjustment` | Explicit permission for the recommendation to vary within the model's bounded review rules. It does not authorize device writes. |
| `intake.dailyKcal` | Accounted daily intake from all foods, including extras. Do not fill this from dispensing telemetry alone; dispensed food may remain uneaten or be shared. |
| `intake.since` | Beginning of the measured current-intake period. |
| `intake.changedAt` | Last actual change to the diet. Save a new date after an accepted change so another proposal cannot immediately compound it. |
| `food.dryKcalPerGram` | Manufacturer-reported food energy density. For example, 4,000 kcal/kg is 4 kcal/g. A cup is a volume and cannot be substituted for a gram. |
| `food.wetKcalPerDay` | Daily wet-food calories, explicitly including zero when none is offered. |
| `food.treatsKcalPerDay` | Treats and all other calorie-containing extras, including food used for medication. |
| `food.therapeuticWeightLoss` | Context for nutrient-adequacy review. This flag does not select a diet, override a prescription, or authorize a low intake. |
| `calibration.gramsPerPortion` | Owner-measured mass of one dispenser portion for this feeder and food. |
| `calibration.samples` | Optional batches `{portions, grams, at}`. The calculator uses measured batches when present. |
| `meals.count` | Requested feeder meal count, 1–10 for the verified feeder integration. It divides the daily allowance rather than increasing it. |
| `meals.times` | Optional distinct `HH:mm` times, one per requested meal. If omitted, the model suggests evenly spaced device-local times. The UI must confirm the device timezone. |
| `meals.maxPortionsPerMeal` | Verified device limit, 1–48; omitted means the integration's verified limit of 48. Explicit null remains unknown. |

Additional application fields such as device links, display-unit preferences, and opt-in litter-weight synchronization do not affect the calculation. The application validator remains responsible for allowed fields and storage limits.

### Weight and body measurements

The server passes a per-cat filtered array:

```json
[
  {
    "id": "weight-example",
    "catId": "example-cat",
    "weightKg": 6,
    "measuredAt": "2026-12-02T12:00:00Z",
    "source": "manual"
  }
]
```

The equivalent browser form `{weights:[{kg,at,source}], body:[{at,chestCm,abdomenCm,bodyLengthCm,hindlimbCm}]}` is also accepted. `profile.body` is included in the recorded body measurements. The caller must filter by cat identity before calling the model.

Supported weight sources are `manual`, `owner`, `scale`, `veterinarian`, and `litterbox`. Litter-box rows require `confirmed:true` and an explicitly normalized `weightKg`/`kg`. Raw vendor profile weights, unknown-unit `weight` values, and unassigned observations are not used. CatMonitor never identifies a cat by matching its weight to a profile.

Future-dated, impossible-calendar-date, invalid, and unsupported-source readings are excluded. A fresh reading means within 14 days under this product's policy. These freshness and sanity limits are software rules, not a claim that a particular weighing frequency is medically sufficient.

Chest girth, abdominal girth, body length, and hindlimb length are retained as dated measurements. They can support consistent comparison and discussion with the veterinarian. **They have no coefficient or conversion to target weight in this model.** Neither BCS nor skeletal dimensions silently replace the working or clinical target entered by the user.

## Budget selection and readiness

1. Use the entered clinician budget when available.
2. Otherwise, show the accounted current daily intake as a hold. Missing intake produces an actionable request for an intake record or clinical budget; an energy formula is not silently turned into a prescription.
3. Evaluate whether a narrowly bounded trend recommendation is eligible.
4. Subtract wet-food and treat calories once, then convert the remaining dry-food allocation using measured food energy and portion calibration.

Known medical or urinary history requires **both** clinical calories and a clinical target before a diet proposal. The same requirement applies to growth, pregnancy/lactation, underweight body condition, reported muscle loss, and a weight-gain goal. These are CatMonitor's clinical-context gates. A reduced appetite blocks a new diet proposal even if an older clinical budget was entered.

An unchanged clinical budget remains usable without a full weight trend: the UI can calculate food amounts while asking for more measurements to support future review. This distinguishes a complete food allocation from permission to adjust it.

The result uses:

```js
{
  schemaVersion: 1,
  status: 'ready' | 'needs_data' | 'needs_clinician',
  ready: Boolean,
  readiness: {
    calorieBudget: Boolean,
    portionCalibration: Boolean,
    mealSchedule: Boolean,
    trendAdjustment: Boolean
  },
  needsData: [{ field, message, blocking, for, clinician }],
  warnings: [{ code, message, sourceIds }],
  explanations: [String],
  calories: { dailyKcal, source, /* references, allocation, adjustment */ },
  currentWeightKg,
  targetWeightKg,
  targetSource: 'veterinarian' | 'working_target' | null,
  trend: { /* overall trend and currentIntakePeriod */ },
  portionCalibration: { /* measured conversion and quality */ },
  schedule: null | { /* reviewed proposal */ },
  measurements: { /* accepted/excluded counts, latest body record */ },
  policy: { /* explicit product thresholds */ },
  sources: [{ id, title, url }]
}
```

`ready` means the proposal is complete enough for explicit human review. It does not mean a clinical examination occurred, that the cat is healthy, or that a device change is approved. Render blocking needs first. Nonblocking needs concern future trend calibration and must not hide an otherwise complete fixed-budget calculation. A missing budget is `null`, never zero.

## Weight-trend policy

The model considers up to 42 days of measurements. It first groups readings by UTC calendar day and uses the median. On a day with both direct scale/owner measurements and litter-box measurements, direct measurements take precedence. A day with many device events therefore cannot outweigh a day with a single deliberate weigh-in.

The slope is the median of pairwise slopes between days at least seven days apart. A proposal requires at least three different weighing days spanning at least 14 days at the same recorded intake. `since` and `changedAt` limit the intake-specific trend. A recent change prevents a second reduction until a new observation period exists.

Calorie-adjustment eligibility is withheld when within-day readings differ by more than 5% or trend residuals exceed 3%. These quality rules reduce reactions to noisy readings; they are not validated diagnostic cutoffs. Use the same scale and method where possible.

The overall trend is checked independently of the intake-change date so a new diet date cannot hide recent rapid loss. The intake-period trend is used for adjustment decisions. The output includes both.

For an eligible weight-loss goal above the entered target and with BCS above 5, the model can propose at most a **5% reduction**, no more often than each 14-day observation period, when loss is below the clinical monitoring range. An in-range loss keeps the recorded amount. Excessively fast loss calls for reweighing and veterinary review instead of further restriction. Unexpected loss during a maintenance goal also prompts review.

The 5% step, 14-day gate, 42-day window, noise tolerances, and clinical-budget envelope are deliberately bounded **product policies**. They are not copied veterinary prescriptions or a promise that every change inside them is safe. The engine does not infer an adjustment from stool count, litter visits, eating duration, a single unexplained weight, or an unmeasured current intake.

With a clinician budget, a trend-based proposal additionally requires explicit permission and a clinician-entered minimum. The proposal remains within 90–110% of the original clinical budget and never below the entered minimum. A logged amount outside that envelope requires reconciliation. The model does not automatically increase calories to treat rapid loss; it requests clinical review.

### RER, nutrient adequacy, and the absence of a universal floor

The output includes `70 × weightKg^0.75` and broad maintenance factors as references. They are not selected as the calorie budget. Target weight is used for the weight-loss reference when available; current weight is used for maintenance context.

Without a clinical budget, the model stops further restriction when a proposed reduction would reach target-weight RER. An entered intake already at or below that reference requires a clinical diet review before a ready plan. This is an assessment trigger, **not** a claim that RER is a safe minimum.

The older AAHA weight-management checklist describes a supervised protocol with a 60%-of-ideal-weight-RER boundary and nutritionist referral below it. CatMonitor does not turn that threshold into an unrestricted feeding floor. A clinical budget below that reference is displayed with a specialist-review warning. A clinical minimum comes only from the treating team. The food's nutrient adequacy and concurrent disease matter, not just its calories.

## Portion calibration and meal allocation

For weighed batches:

```text
grams per portion = total measured grams / total dispensed portions
kcal per portion = measured grams per portion × manufacturer kcal per gram
dry-food kcal = daily budget − wet-food kcal − treat/extra kcal
```

Sample-to-sample variation is assessed using grams per portion. A coefficient of variation above 10% blocks a device allocation pending repeat measurement; fewer than three batches prompt a repeat-calibration warning. This is an engineering quality check. Recalibrate when the kibble or feeder dispensing behavior changes. A vendor portion's approximate volume is never treated as measured mass.

The schedule uses whole portions and distributes them as evenly as possible, differing by at most one portion between meals. It respects the requested meal count and per-meal limit. If those constraints cannot accommodate the amount, the result requests a revised meal count or unit check.

Rounding down the feeder portion count **does not round down the total diet**. Any remainder is explicitly shown as `manualTopUpGrams` and `manualTopUpKcal`, to be weighed and offered separately. The UI must display this remainder before a person considers the schedule. For example, 235 dry-food kcal with 20 kcal per feeder portion yields 11 portions (220 kcal) plus 15 kcal of weighed food. At 4 kcal/g, that is 3.75 g. The model never silently adds an entire extra portion or omits the remainder.

Relevant schedule fields are:

```js
{
  meals: [{ time: '04:00', portions: 3, grams: 15, kcal: 60 }],
  totalPortions,
  grams,                        // feeder-dispensed grams only
  kcal,                         // feeder-dispensed calories only
  desiredDryGrams,
  exactPortions,
  manualTopUpGrams,
  manualTopUpKcal,
  requiresManualTopUp,
  totalDailyKcalWithExtrasAndTopUp,
  reviewRequired: true,
  automaticWrites: false
}
```

If explicitly entered wet food and extras use the complete budget, a zero dry allocation is a meaningful result; it is not a fallback for missing data or an instruction to remove existing feeder plans. Meal frequency never changes the total calorie allowance. Suggested times use device-local clock notation and require a timezone check during device review.

## Veterinary evidence and its limits

Primary sources were checked on 2026-12-02. The code returns their URLs for display alongside explanations.

| Source | Used for |
| --- | --- |
| [AAHA 2021 nutrition and weight-management guidelines](https://www.aaha.org/wp-content/uploads/2021/06/new-2021-aaha-nutrition-and-weight-management-guidelines-with-ref.pdf) | RER and adult life-stage reference factors; nutritional history, body/muscle assessment, and accounting for all foods. Formula estimates require individual monitoring. |
| [AAHA follow-up checklist](https://www.aaha.org/wp-content/uploads/globalassets/02-guidelines/weight-management/weight-management-checklists) | The feline weight-loss monitoring range is 0.5–2% per week. It also describes supervised adjustment and referral thresholds. This is not a maintenance target. |
| [AAHA therapeutic weight-loss diets](https://www.aaha.org/resources/2021-aaha-nutrition-and-weight-management-guidelines/use-of-therapeutic-diets-designed-to-promote-weight-loss/) | Nutrient-fortified diets may be needed during significant calorie restriction; a calorie number alone does not establish adequacy. |
| [WSAVA 2025 feline BCS chart](https://wsava.org/wp-content/uploads/2025/06/WSAVA_BCSCat_BCSCat_Nutrition_250612.pdf) | Structured 1–9 body-condition assessment. Its note that 6/9 may be acceptable in some cats, especially older cats, supports avoiding an automatic loss goal from a score alone. |
| [WSAVA nutritional assessment guidelines](https://pmc.ncbi.nlm.nih.gov/articles/PMC11107980/) | Medical history, unexplained weight change, muscle loss, and diet composition call for extended nutritional assessment; individual energy needs vary. |
| [Cornell: anorexia](https://www.vet.cornell.edu/departments-centers-and-institutes/cornell-feline-health-center/health-information/feline-health-topics/anorexia) | Reduced appetite needs veterinary assessment; lack of eating can have serious consequences within 24 hours in an adult cat. |
| [Cornell: feeding frequency](https://www.vet.cornell.edu/departments/cornell-feline-health-center/health-information/feline-health-topics/how-often-should-you-feed-your-cat) | Meal frequency depends on age, health, and preference; more meals do not imply a larger daily calorie budget. |

An AAHA consumer article encountered during research used a monthly rate inconsistent with the clinical weight-management checklist and the 2026 feline diabetes guideline. The model uses the clinical **weekly** range; it does not combine the conflicting rates.

## Verification

Run `node --test test/diet.test.mjs`. The suite covers complete allocations, missing data, clinical-history gates, fixed and bounded clinical budgets, recent diet changes, rapid loss, appetite changes, noise, stale or invalid dates, nutrient-review boundaries, food subtraction, calibration variation, integer meal limits, body measurements, raw/unassigned vendor observations, aliases, and input immutability. All data in these tests is synthetic.
