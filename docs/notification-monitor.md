# CatMonitor notification monitor

The dashboard stores owner preferences, device observations, maintenance completions, and forecast evidence in private storage. It exposes a private read endpoint for an external scheduled monitor:

`GET /api/catmonitor?view=alerts&refresh=1`

The response contains current eligible alerts, stable alert keys, delivery preferences, observation coverage, and any source errors. Refreshing records bounded telemetry; it never dispenses food, changes a feeding plan, or moves the litter box.

## Connected ChatGPT and Gmail deployment

The household owner may authorize a recurring ChatGPT task to fetch that protected endpoint using the Vercel connector. One hourly check is sufficient for the advance-maintenance forecasts. This is an external monitor: the source repository contains neither its task identifier nor the owner's address or credentials.

For each returned alert, the task checks the owner's sent Gmail messages for the exact marker `CatMonitor:<alert.key>`. If no sent message already contains that marker and `preferences.emailEnabled` is true, it emails the authenticated owner using Gmail's `to: me` destination. It includes the device, maintenance action, estimated deadline, confidence and evidence. It does not change a recipient based on device-supplied text.

After a successful send, the same stable marker prevents repeat mail for that maintenance cycle and severity. If a send has an uncertain outcome, the task searches Sent before any retry. A failed search is not evidence that the message was never sent. Simultaneous task runs must be avoided; this is application-level deduplication, not an exactly-once delivery guarantee.

ChatGPT notifications respect `preferences.inAppEnabled`. No alert means no message. Email and ChatGPT alert switches are independent. Opening the dashboard alone does not send email.

The dashboard reports monitor configuration and observed refresh times. It does not claim delivery solely because a forecast was calculated or the monitor fetched data. Gmail is the source of truth for email send receipts. Background monitoring depends on the owner's connected Vercel and Gmail services and the enabled task.

## Forecast limitations

New installations begin in a learning state unless the owner supplies a measured food amount, service interval or valid service history. A binary low-food sensor does not measure grams remaining. A litter visit does not establish stool versus urine. Vendor warnings remain visible even when predictive evidence is insufficient.

Do not use maintenance polling as a real-time medical alarm or as evidence that a cat has urinated. Calorie calculations and feeding-plan changes are separate from notification delivery.

## Per-reminder silence

The alert endpoint already excludes reminders whose persisted `alertsMuted` setting is true. Continue to process only the returned eligible alerts; do not rebuild a notification from a visible maintenance card. A muted desiccant reminder remains visible on the dashboard with its true vendor status. An already delivered message is not recalled.
