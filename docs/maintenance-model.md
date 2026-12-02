# CatMonitor maintenance model

This model estimates when to refill, empty, clean, or replace supplies. It separates owner-recorded work, vendor observations, and forecasts. It sends no email and makes no device writes. API persistence, scheduling, and delivery are handled outside these modules.

## Modules and API

`lib/telemetry.mjs` exports:

```js
await collectTelemetry({ now: Date.now(), budgetMs: 40000 });
```

The collector uses only existing allowlisted data endpoints and session safeguards. It opens no MQTT/IM session. Each HTTP operation shares an absolute deadline, with an overall collection budget capped at 40 seconds. Failed provider or supplemental reads produce a partial snapshot and sanitized errors, rather than fabricated values. Injectable clients support local tests without contacting vendors.

`lib/maintenance.mjs` exports:

```js
const telemetry = mergeTelemetry(previousTelemetry, newSnapshot, {
  maxEvents: 5000,
  maxObservations: 2000,
  retentionDays: 180,
});

const result = buildMaintenance({
  now: Date.now(),
  telemetry,
  maintenanceEvents,
  settings: settings.maintenance, // { byDeviceRef: { ... } }
});
```

It also exports `MAINTENANCE_TYPES` and `normalizeMaintenanceEvents(events)`. The latter validates the model's core event shape and removes repeated IDs; the API still validates requests before persistence.

### Snapshot contract

The telemetry snapshot contains:

- `version`, `collectedAt`.
- `devices`: `{ref,provider,index,name,model,online,timezone,observedAt}`. Feeders also expose the observed `feedingPlanEnabled` Boolean when available.
- `events`: `{id,deviceRef,provider,type,at,source:'vendor',values,catRef?}`.
- `observations`: `{id,deviceRef,provider,type,at,values}`.
- `feedingPlans`: normalized plans with `deviceRef`, a hashed `id`, `enabled`, `executionTime`, `timezone`, `portions`, and `repeatDays`.
- `feedingPlanDevices`: devices whose plan list was successfully refreshed, including an empty list. A failed plan read does not erase previously known plans.
- `cats`: `{ref,provider:'airpet',name,profileWeight:{value,unit:null},profileWeightKg:null,observedAt}`.
- `coverage`: bounded history ranges, returned counts, requested limits, `saturated`, and `complete:false`.
- `providerStatus`: connection availability and whether the refreshed device inventory was complete.
- `errors`: provider, optional device reference, operation, code, and a safe message.

`mergeTelemetry` adds `cycleAnchors`, which must be persisted with the rest of telemetry. These small records preserve counter/countdown cycle identity and the earliest countdown due estimate independently of raw-history retention. They change only when a counter/reset transition is observed. They explicitly do not confirm physical maintenance.

Device references are the first 24 hexadecimal characters of SHA-256 over `provider + ':' + serial`. Cat references hash the vendor cat identifier under a separate prefix. Event IDs hash the device reference, source record identity, and event type. The returned snapshot contains no raw serials, raw cat/record IDs, account identifiers, passwords, tokens, or signing keys.

### Known event and observation meanings

| Type | Values and interpretation |
|---|---|
| `food_dispensed` event | Actual reported `portions` and `dispensingSource`. Not grams eaten. |
| `eating_visit` event | `durationSeconds` and the observed vendor pet name when available. Does not subtract food from the hopper. |
| `food_low_alert` event | An explicit historical low-food warning. |
| `litter_visit` event | Currently limited to the confirmed vendor event-type-3 case. |
| `litter_observation` event | Other vendor record types whose meaning is not verified, including type 21. |
| `food_supply` observation | `low:true`, `low:false`, or `low:null`, and `levelKind:'binary'`. Missing data remains unknown. |
| `waste_usage` observation | Vendor `count`, `warningCount`, `maxCount`, `vendorPercentage`, and optional reset timestamp. It is a usage-counter proxy, not a measured fill level. |
| `deodorant_status`, `desiccant_status` | Vendor reminder `remainingDays`, optional `expired`, and optional reminder-reset timestamp. |

Litter records always leave `eliminationType:null`. The shared litter box does not identify urine versus stool, and neither visit duration nor weight is used to infer it. A `catRef` is included only when the vendor actually confirms a nonzero cat assignment. Unassigned records remain unassigned.

The available primary evidence does not establish the units of AIRPET's raw profile/record weight fields. They are preserved with `unit:null`; no kilograms or pounds conversion is invented. A diet or health model must use explicitly confirmed weight units.

## Owner settings and completed-work logs

Settings live under:

```js
settings.maintenance.byDeviceRef[deviceRef] = {
  food_refill: {
    gramsPerPortion: 5,       // owner-measured calibration, not a vendor default
    capacityGrams: 500,      // optional, for a known filled-to-capacity log
    remainingGrams: 250,     // optional current owner-entered baseline
    remainingAt: '2026-01-01T12:00:00Z',
    reserveGrams: 50,
    intervalDays: 10,        // optional alternative owner interval
    leadHours: 24,
  },
  waste_empty: { earlyCount: 25, earlyFraction: 0.8, intervalDays: 4, leadHours: 24 },
  feeder_clean: { intervalDays: 7, leadHours: 24 },
  litter_clean: { intervalDays: 7, leadHours: 24 },
  litter_change: { intervalDays: 21, leadHours: 48 },
  deodorant_replace: { intervalDays: 20, leadHours: 24 },
  desiccant_replace: { intervalDays: 30, leadHours: 24 },
};
```

Those numbers illustrate the schema. They are not default maintenance recommendations and are not installed as inferred owner preferences. No cleaning/change interval is invented when settings and completed-work history are absent.

The application defaults only its reminder policy: `leadHours` is 24 if omitted, and a learned-warning or vendor-warning-count target uses `earlyFraction:0.8` if an explicit valid fraction/target is absent. These are visible application choices, not claimed manufacturer requirements. Food forecasting also accepts `earlyFraction` for completed low-warning cycles.

Each completed-work log has this shape:

```js
{
  id: 'stable-request-uuid',
  deviceRef: '24-character-runtime-hash',
  type: 'food_refill',
  at: '2026-01-01T12:00:00Z',
  details: { remainingGrams: 250 }
}
```

Supported types are `food_refill`, `waste_empty`, `feeder_clean`, `litter_clean`, `litter_change`, `deodorant_replace`, and `desiccant_replace`.

For food, use one quantity meaning: `remainingGrams` is the owner-entered amount after filling; `addedGrams` is a top-up; or `filledToCapacity:true` uses configured capacity. A top-up alone cannot establish previously unknown inventory. A refill without a known resulting amount invalidates an old quantitative baseline instead of pretending the amount remained unchanged. `details.wasLow` and `details.wasFull` can record an owner's observation immediately before a refill or emptying, helping establish warning cycles.

Other maintenance types need no details. Logging completed work records what the owner did. It does not clean a device, dispense food, reset a counter, or change a vendor setting.

## Forecast methods

### Food refill

With an owner-entered inventory baseline and measured grams per portion, the inventory model subtracts actual recorded dispensing once. It does not subtract eating visits or subtract scheduled meals again. A known top-up adds supply; an explicit new measured baseline replaces the old ledger.

Future use is a weekly average from enabled recurring plans, adjusted by sufficiently observed manual dispensing. Unknown or empty repeat-day lists are not treated as daily recurrence. A disabled global schedule contributes no scheduled portions. This is an average-rate forecast, not a claim about the exact future meal that empties the hopper.

The due estimate targets the configured reserve amount. The card labels remaining grams as a `model_estimate` and states the uncertainty from missing vendor records and variation in portion weight. The binary hopper sensor cannot supply a measured percentage, an exact remaining amount, or its low-food threshold.

After at least two separate completed refill cycles reach an explicit warning, the model can also target 80% of the median observed warning interval, or the owner's chosen fraction. Repeated low polls within one refill cycle count once. A currently active, recent explicit low signal produces an alert and no invented remaining-grams value.

### Waste drawer

The counter model projects an early usage threshold from increasing observations at least 12 hours apart. The default early target is 80% of the returned vendor warning-count setting; an owner can set a counter target or an interval instead. The result remains a counter proxy, never a physical fill percentage, stool count, or inferred elimination volume.

A decrease or explicit reset timestamp starts a new counter segment, so old counts do not inflate the new rate. A derived `waste_counter_reset` event explicitly carries `physicalEmptyConfirmed:false`. Conversely, an owner-recorded physical emptying establishes a new effective baseline even if the vendor counter has not been reset. Completed cycles with explicit recorded full warnings can also support the warning-interval method.

### Cleaning and litter changes

These require a dated completed-work log plus an owner interval, or at least two complete recorded intervals from which to learn the median cadence. Learned cadence describes the owner's past routine, not a measured cleanliness condition or a veterinary recommendation. A configured interval without a last-completed date remains in a learning state.

### Deodorant and desiccant

Vendor countdowns support reminders ahead of the vendor due time with whole-day precision. The earliest due estimate within a countdown cycle is retained so hourly polling does not push the deadline later. An increasing countdown can identify a reminder reset, but does not prove a physical replacement occurred.

After the owner logs a physical replacement, an unchanged old vendor countdown does not immediately recreate the old alert. The model uses the owner interval/history until a new reminder-reset transition is observed.

## Card contract and notifications

Each card contains:

```js
{
  id, provider, deviceRef, type, label,
  status,                   // learning | scheduled | soon | due | alert | unavailable
  dueAt, remindAt,           // ISO UTC or null
  lastCompletedAt,           // owner-recorded work only, or null
  cycleKey,                  // stable through polling and history trimming
  confidence: { level, reason }, // none | low | medium; not a probability
  basis: [],                 // human-readable evidence and assumptions
  estimate: {},              // method-specific quantities, labels, and limitations
  learning: { state, needed: [] },
  summary,
}
```

`soon` means the reminder time has arrived but the due estimate is still ahead. `due` means the estimate has arrived. `alert` means a recent explicit vendor condition/reminder is active. `unavailable` can indicate a stale counter that needs refreshing. `learning` has no invented due date.

Notification deduplication should use the device reference, maintenance type, and `cycleKey`. Do not key messages on the hourly forecast timestamp or a moving due estimate. Owner-completed logs normally anchor the key to their stable event ID. Counter/countdown-only cycles use persisted `cycleAnchors`. Delivery state and sent-message deduplication belong to the API/notification service.

## Evidence and limits

The collector reuses the project's verified readers in `lib/petlibro.mjs` and `lib/airpet.mjs`. PETLIBRO field evidence comes from the [pinned primary integration](https://github.com/jjjonesjr33/petlibro/tree/132e68d22898467b6b7da9db46e1d8da056a0d31/custom_components/petlibro), including `one_rfid_smart_feeder.py`: explicit `realInfo.surplusGrain:false` means low, and `remainingDesiccantDays` is a reminder countdown. The public [Meowant API reference](https://github.com/Abbondanzo/ha-meowant/blob/main/API.md) describes the common device list, configuration, reminder, and bounded history endpoints used by the AIRPET collector. No private account research or credentials are included here.

Vendor histories are bounded. Requested limits and observed records do not prove completeness. Food estimates are therefore capped at low confidence for the inventory method. Repeated independent cycles or sufficiently observed counter trends can reach medium confidence, with their basis shown. No precise statistical confidence interval is fabricated.

All tests use synthetic records or injected mock clients. Tests cover cold starts, repeated events, supply anchors/top-ups, warning cycles, counter resets, completed-work reconciliation, countdown drift, retention-stable cycle identity, safe telemetry normalization, and the collector's read-only contract. No new live collection or device mutation was performed as part of this implementation.

## Muting a reminder

`settings.maintenance.byDeviceRef[ref][type].alertsMuted` is an explicit Boolean. The model keeps the card, vendor status, countdown, due date, cycle key and completion history intact. The service excludes muted cards from its eligible alert feed, so the configured monitor suppresses both CatMonitor messages and email for that reminder. Other devices and maintenance types remain independent.

The desiccant card exposes **Silence desiccant alerts** and **Enable desiccant alerts**. This is a durable household preference. It neither resets the vendor reminder nor records a replacement. It does not change PETLIBRO app notification settings or the feeder’s general sound setting. Re-enabling restores eligibility with the same cycle key; existing send deduplication still applies.
