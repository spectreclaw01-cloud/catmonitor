# CatMonitor · Food/Poop Weight Control

A private household dashboard for connected PETLIBRO RFID feeders and AIR PET litter boxes. CatMonitor combines device controls, owner-entered body measurements, measured weight trends, calorie and portion planning, and predictive maintenance reminders.

## Private Google login release

This revision adds application-level Google sign-in restricted to an exact private Gmail allowlist. The dashboard, data APIs and device controls require a verified household session; direct API calls cannot bypass the login page. Login configuration, approved addresses and session keys remain in deployment settings. The Google Web Client ID must be registered for the canonical origin before this revision is promoted to production. See [Google sign-in setup and release checks](docs/google-sign-in.md).

## Included

* A cozy, cat-themed dashboard with native SVG illustrations, individual profile accents, an at-a-glance home summary, and responsive cards and action sheets. Light uses warm cream and sage; Night uses midnight navy and apricot. Light, Night and System appearance are explicit, with Night as the initial default and the selection remembered.
* Live device summaries, feeding plans, activity history, litter-box state and supported physical/settings controls.
* Individual cat profiles with editable, dated chest, abdomen, body length, hindlimb length, body-condition and weight history. Progress shows changes since the previous measurement and baseline; corrections retain the original record.
* A transparent calorie-budget and meal calculator using measured food energy density and feeder calibration. Named foods, label links, can size, fractional-can servings and wet-meal windows are editable; wet food and treats are included once in the budget.
* Hold, Gentle, Standard and Clinician-guided diet policies with bounded reviews, plus meal count, timing windows and portion distribution. New supported measurements recalculate the proposal.
* Optional import of vendor-identified litter-box weight events after the owner confirms units and provides a recent manual scale baseline. Unknown visits are never assigned from weight alone.
* Per-cat observed bathroom visits, last visit and coverage context alongside body progress. Machine activity is not labeled as confirmed poop or urine.
* Private persistent profiles, observations and maintenance logs with conditional writes to prevent one session overwriting another.
* Advance food-refill, waste-drawer, cleaning, litter-change and replacement reminders, with confidence and evidence displayed. Desiccant alerts have a persistent per-feeder silence/enable button; the actual reminder remains visible.
* A private hourly Vercel scheduled worker for telemetry refresh, plus the existing ChatGPT/Gmail workflow for authorized maintenance emails.

## Dashboard appearance

The home page keeps cat profiles, meals, litter-box controls and care reminders together. Detailed food information, cleaning schedules and device settings expand on request. Daily summaries use the saved household data. Weight records distinguish dated weigh-ins from app or screenshot references, so an existing reference remains visible without becoming a new measurement. References preserve their reported date and known unit; unknown vendor units remain explicit. An incomplete forecast stays visibly incomplete. Appearance changes do not alter device schedules, calorie calculations, health restrictions or maintenance settings.

The theme lives in `dashboard-theme.css`, loaded after the base styles. The illustrations are local SVG markup, so the dashboard does not need external images or font services. Keyboard focus, reduced-motion preferences and the existing action confirmations are retained.

For manual layout review, `/dev/viewport.html` displays the actual dashboard at phone, tablet and desktop widths. It uses the same protected deployment and saved household data; it is not a demo household.

## How food planning works

Body measurements are recorded as context; they do not determine an ideal body weight by themselves. The calculator uses current measured weight, body condition, a working target, verified food calories, all daily extras, and weighed grams per feeder portion. It translates a clinician-entered calorie budget or a logged current intake into whole feeder portions plus any separately weighed remainder.

A meal-frequency choice divides the daily budget rather than increasing it. The dashboard shows the proposed times and amounts before an owner changes the feeder plan. No food is automatically reduced because a cat visits the litter box, and no medical inference labels a machine visit as stool or urine.

The trend model requires multiple days of consistent measurements. Medical/urinary history, reduced appetite, excessive loss, uncertain calibration or missing data restrict or block new recommendations. Clinical references and product-specific bounds are documented in [the diet model](docs/diet-model.md). The software is a planning aid, not a diagnosis or a substitute for an individualized veterinary feeding plan.

Add each new body measurement with its actual date. Existing measurements with an unknown date remain an undated baseline instead of becoming a new reading on deployment. A correction appends a replacement and keeps the original for audit. A smaller or larger girth is reported as a measurement change; the app does not equate it with a proven change in body fat. See [measurement history](docs/measurement-history.md) for correction and progress behavior and [bathroom and weight context](docs/bathroom-model.md) for the event-identity and coverage rules.

## Maintenance learning

Log an actual refill, emptied drawer, full litter change, clean or supply replacement. Enter measured food remaining and portion mass if available. The model learns complete warning/service cycles and uses current feeding schedules and bounded telemetry where supported. It marks insufficient data as learning instead of manufacturing a remaining level or deadline. See [the maintenance model](docs/maintenance-model.md).

Maintenance completion logs do not physically move a machine or silently reset its vendor counters. Device operations remain separate, explicit controls. Alerts distinguish an estimated advance notice from a current vendor warning.

## Research basis

The [searchable evidence library](research.html) and [research synthesis](docs/research/synthesis.md) separate original studies, reviews and guidelines, record whether an abstract or full text was examined, and map findings to product decisions. Research review does not constitute veterinary accreditation or clinical validation of CatMonitor.

## Direct access and hosting

The dashboard and APIs run on Vercel, with household records in private Vercel Blob storage. Opening the dashboard, reading saved data and using its supported controls do not require an active ChatGPT conversation. Device connectivity still depends on the respective vendor services.

The custom address is [cat.terraforjada.com](https://cat.terraforjada.com). Its Cloudflare CNAME routes to the Vercel project, with a managed HTTPS certificate and Vercel Authentication covering all deployments. DNS resolution, authenticated API reads, and anonymous access protection have been verified on this hostname. Before attaching a custom production domain, set Vercel Authentication to **All Deployments** (`ssoProtection.deploymentType: "all"`), not **Standard Protection** / `all_except_custom_domains`. Keep that existing gate active during Google login configuration. This revision also verifies application sessions in its routing middleware and each HTTP API; same-origin action checks alone do not authenticate a caller. Vercel made [production authentication free on every plan in September 2026](https://vercel.com/changelog/protect-production-deployments-for-free-on-every-plan).

Before changing the platform gate, verify that anonymous page and API requests are blocked and that every approved account can use the dashboard after Google sign-in. The legacy connector email monitor cannot satisfy the new application-session boundary; its connection must be replaced or explicitly reported unavailable, never exempted from authentication. Do not place authentication bypass tokens in source or public links.

## Local development

Use Node.js 22 or later:

```sh
npm ci
npm test
```

Deploy the static root assets, login files, `session.js`, `proxy.js`, `api/`, `lib/`, `package.json`, `package-lock.json` and `vercel.json` together. Keep production behind an authentication boundary. The existing Vercel deployment uses Vercel Authentication; do not expose a device-control installation publicly without equivalent authentication and authorization.

Required vendor protocol configuration also lives outside source: `AIRPET_APP_KEY`, `AIRPET_APP_ID`, `AIRPET_PRODUCT_ID`, and `PETLIBRO_APP_SN`. Supply values from a legitimately configured vendor client; the repository does not distribute signing material.

Configure credentials only in the deployment provider's secret settings. No environment file, credential, owner identifier, live verification payload, private runtime data or device serial is included in this repository. Do not commit such files later.

### Deployment configuration names

| Setting | Purpose |
| --- | --- |
| `CATMONITOR_GOOGLE_CLIENT_ID` | Google Web Client ID for identity-only sign-in |
| `CATMONITOR_ALLOWED_EMAILS` | Exact comma-separated Gmail allowlist; private deployment setting |
| `CATMONITOR_SESSION_SECRET` | At least 32 random bytes encoded as base64url; secret signing key |
| `CATMONITOR_AUTH_ORIGIN` | Exact canonical HTTPS origin for login and session checks |
| `PETLIBRO_EMAIL`, `PETLIBRO_PASSWORD` | Shared feeder-account credentials; server only |
| `AIRPET_EMAIL`, `AIRPET_PASSWORD` | Shared litter-box account credentials; server only; preserve entered capitalization |
| `AIRPET_APP_KEY`, `AIRPET_APP_ID`, `AIRPET_PRODUCT_ID` | Server-only vendor protocol configuration |
| `PETLIBRO_APP_SN` | Server-only vendor client identity |
| `AIRPET_COUNTRY` | Exact signup country; US is the adapter default |
| `AIRPET_INSTALLATION_ID` | Stable installation identifier, configured outside the repository |
| `AIRPET_AUTH_PAUSED` | Stop authentication attempts during a provider lockout |
| `BLOB_READ_WRITE_TOKEN` or the platform's Blob OIDC connection | A connected **private** Blob store for household data |
| `CATMONITOR_NAMESPACE` | Optional cache namespace when the platform project ID is unavailable |
| `CATMONITOR_EXTERNAL_MONITOR_ENABLED` | Set to true only after the owner's external notification monitor is configured |

Variable names are documented here; their values are never source files. The app keeps account sessions on the server. A device reference is a runtime selector, not an authentication credential.

## Routes

| Route | Behavior |
| --- | --- |
| `/login.html` | Generic public Google sign-in page; no household information |
| `GET /api/auth` | Existing session or fresh signed browser challenge |
| `GET /api/auth?action=session` | Minimal session status; no challenge on an unsigned request |
| `POST /api/auth` | Same-origin Google login or session-protected logout |
| `/` | CatMonitor dashboard, requiring an approved household session |
| `GET /api/control?provider=petlibro&view=summary` | Feeder connection and device summary |
| `GET /api/control?provider=airpet&view=summary` | Litter-box connection and device summary |
| `GET /api/control?provider=...&device=0` | Selected device's supported controls and current settings |
| `GET /api/control?provider=airpet&device=0&live=1` | Bounded live state query, without a motion command |
| `POST /api/control` | Explicitly confirmed, validated same-origin device action |
| `GET /api/catmonitor` | Saved profiles/history, calculated plans and maintenance forecasts |
| `GET /api/catmonitor?refresh=1` | Refresh bounded telemetry and save observations; no physical action |
| `GET /api/catmonitor?view=alerts&refresh=1` | Private forecast/alert feed for the authorized monitor |
| `POST /api/catmonitor` | Save a profile, dated body/weight measurement or correction, actual maintenance event or preferences |

The old `/api/check` and `/api/airpet` GET routes redirect to the shared device entry point. `POST /api/catmonitor` requires `X-Catmonitor-Action: 1`, JSON, the current revision and a same-origin request. Saves support stable record IDs and optional request IDs; clients do not automatically retry a timed-out mutation.

## Background telemetry refresh

`api/monitor.mjs` uses a private Vercel Schedules trigger and calls the existing telemetry reader hourly. It has no public HTTP route and does not operate devices or send email. A conditional private-storage lease coordinates scheduled invocations, and bounded execution receipts prevent duplicate runs. Interactive and external-monitor refreshes retain their separate freshness check.

The production worker has completed a refresh with no provider errors. After future deployments, verify the schedule and its execution history in Vercel. The official [Schedules CLI](https://vercel.com/docs/cli/schedules) supports `vercel schedules inspect catmonitor-refresh --json`, `vercel schedules invoke catmonitor-refresh`, and `vercel schedules executions list catmonitor-refresh --since 1h --json`. A successful build alone is not proof of a completed refresh.

## Notifications and boundaries

Follow [the notification-monitor runbook](docs/notification-monitor.md) to configure an authorized external hourly monitor. Background email currently depends on the ChatGPT/Gmail monitor; the Vercel dashboard alone does not send email. That connector has deployment authentication only and cannot read the new session-protected feed. This revision reports `private_connection_required` when that legacy monitor is enabled; do not claim email delivery works until a separately authenticated connection is implemented and verified. A custom domain does not remove that dependency. The connected Gmail account is the destination; addresses and task identifiers are not embedded in source. The owner's email and in-app switches can independently pause future messages.

All vendor actions are allowlisted. Accepted delivery, confirmed state and uncertain outcomes are distinct. Physical operations are not deployment smoke tests. Firmware installation, device removal, factory reset, sensor disabling, RFID rebinding and unverified emptying commands are not exposed. See [device-control scope](docs/device-controls.md).

The integration uses independently documented vendor protocols, not an official vendor partnership. Provider interfaces can change. The tests cover protocol frames, state eligibility, read-only session recovery, action serialization, persistent-write conflicts, forecast behavior and diet-calculation safeguards.

