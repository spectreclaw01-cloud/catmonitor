# Dated measurements and corrections

CatMonitor stores weight and tape measurements separately from feeding preferences. Saving food, diet intensity, meal timing or health notes does not turn an old body size into a fresh measurement.

## Adding a reading

`log_body_measurement` accepts a `bodyMeasurement` object with a stable `id`, a saved `catId`, an actual `measuredAt` date/time and at least one numeric value: `chestCm`, `abdomenCm`, `bodyLengthCm`, `hindlimbCm` or whole-number `bcs` from 1 through 9. `notes` is optional. The UI converts inches to centimeters before saving.

`log_weight` accepts a `measurement` object with a stable `id`, `catId`, actual `measuredAt`, `weightKg` and an allowed deliberate measurement source. The UI converts pounds to kilograms. Device imports follow their separate identity, unit and baseline checks; a profile weight is not automatically entered as a fresh scale reading.

The ordinary profile editor retains existing measurements and their exact timestamps when they were not changed. A changed body value or measurement date adds a history observation. Existing pre-history values become a baseline; when their measurement date is unknown, `measuredAt` remains null. Save time is not substituted for measurement time.

## Correcting a mistake

A correction uses the same operation with a **new** record ID and `supersedesId` referencing one active reading belonging to the same cat. It appends a replacement rather than editing the previous record. The original remains visible with a superseded status. A second correction must target the current replacement, not an already superseded original.

Calculations use active records only. Correcting a deliberate weight also rechecks existing device imports against the corrected independent baseline, so a value admitted under a mistaken baseline cannot continue to influence the diet trend. Conflicting imports are excluded and labeled; deliberately corrected machine readings cannot reappear as new imports on the next refresh.

The server preserves recorded history and rejects further deliberate additions when the bounded history reaches capacity, rather than silently dropping older owner readings. Passive device history has a separate bounded retention policy.

## Reading progress

The state response includes:

* `measurements`: active, accepted weights for the diet and chart.
* `weightHistory`: audit rows, including superseded and excluded readings with status.
* `bodyMeasurements`: body history and any undated legacy baseline.
* `bodyTrends`: latest, previous and baseline values for each dimension, BCS and weight, with absolute/percentage changes where comparisons exist.

Partial measurements update only the dimensions actually measured. Backdated readings remain in chronological history rather than replacing a later measurement. A correction can revise a prior comparison. Progress describes smaller/larger measurements, lower/higher BCS, and lighter/heavier weight; it does not diagnose fat gain or fat loss from a tape measure alone.

All saves use the existing revision check, conditional storage write and stable request identifiers. Two sessions cannot silently overwrite each other's changes. Neither measurement operation sends a physical device command. The diet recommendation is recalculated from accepted current data after saving; device schedules remain explicit owner actions.
