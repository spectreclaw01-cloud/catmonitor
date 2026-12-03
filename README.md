# CatMonitor · Food/Poop Weight Control

A private household dashboard for connected PETLIBRO RFID feeders and AIR PET litter boxes. CatMonitor combines device controls, owner-entered body measurements, measured weight trends, calorie and portion planning, and predictive maintenance reminders.

## Private household sign-in

The deployed authentication mode uses Cloudflare Access and a one-time code sent to an approved Gmail inbox. Access is restricted to the exact household email allowlist. This is email verification, not Google OAuth. The application independently verifies Cloudflare's signed identity token before returning household data or operating a device, so a direct origin request cannot bypass the access gate. Login settings, approved addresses, audiences and signing keys remain outside source. Optional Google Identity Services support is prepared but requires a real configured Google Web Client ID and separate verification before activation. See [private sign-in setup and verification](docs/google-sign-in.md).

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
* A private hourly Vercel scheduled worker for telemetry refresh, with the existing ChatGPT/Gmail care-alert workflow preserved through an authenticated compatibility feed. Telemetry refresh and email delivery have separate execution receipts.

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

The custom address is [cat.terraforjada.com](https://cat.terraforjada.com). Cloudflare proxies this hostname to the Vercel project and applies an Access policy to the entire site. The policy permits only exact approved email addresses, verified by an inbox code. The Vercel routing proxy and every public HTTP API also verify the signed Access identity, its issuer and application audience, its expiry, and the private email allowlist. Same-origin action checks alone do not authenticate a caller.

During setup, keep the existing Vercel Authentication gate on **All Deployments**. Once Cloudflare Access, DNS proxying and origin JWT checks are deployed and verified, the canonical custom domain may use the household Access gate while Vercel aliases and previews retain platform protection (`all_except_custom_domains`). Do not change this setting before origin validation is active. Verify that anonymous and forged-token requests remain blocked and that approved household accounts can complete email-code sign-in. Do not place authentication bypass tokens in source or public links.

The existing email monitor uses the owner’s authenticated Vercel connector to read an immutable, platform-protected compatibility deployment. It does not receive an exemption from the new dashboard login. The compatibility target is configured in the private automation, not committed to source.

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
| `CATMONITOR_AUTH_PROVIDER` | `cloudflare` for the deployed email-code gate; `google` for separately configured optional GIS mode |
| `CATMONITOR_CF_TEAM_DOMAIN` | Cloudflare Access team hostname, without scheme; configured outside source |
| `CATMONITOR_CF_AUDIENCE` | Exact Cloudflare Access application audience; configured outside source |
| `CATMONITOR_GOOGLE_CLIENT_ID` | Optional Google Web Client ID; required only for Google mode |
| `CATMONITOR_ALLOWED_EMAILS` | Exact comma-separated Gmail allowlist; private deployment setting |
| `CATMONITOR_SESSION_SECRET` | At least 32 random bytes encoded as base64url; CSRF/session signing key |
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
| `CATMONITOR_EXTERNAL_MONITOR_CHANNEL` | `vercel-protected-compatibility` only after verifying the owner-authenticated compatibility feed |

Variable names are documented here; their values are never source files. The app keeps account sessions on the server. A device reference is a runtime selector, not an authentication credential.

## Routes

| Route | Behavior |
| --- | --- |
| `/login.html` | Generic provider-aware sign-in page; no household information |
| `GET /api/auth` | Verified Access session in Cloudflare mode; session or browser challenge in Google mode |
| `GET /api/auth?action=session` | Minimal session status; no challenge on an unsigned request |
| `POST /api/auth` | Session-protected logout; Google login only when Google mode is configured |
| `/` | CatMonitor dashboard, requiring an approved household session |
| `GET /api/control?provider=petlibro&view=summary` | Feeder connection and device summary |
| `GET /api/control?provider=airpet&view=summary` | Litter-box connection and device summary |
| `GET /api/control?provider=...&device=0` | Selected device's supported controls and current settings |
| `GET /api/control?provider=airpet&device=0&live=1` | Bounded live state query, without a motion command |
| `POST /api/control` | Explicitly confirmed, validated same-origin device action |
| `GET /api/catmonitor` | Saved profiles/history, calculated plans and maintenance forecasts |
| `GET /api/catmonitor?refresh=1` | Refresh bounded telemetry and save observations; no physical action |
| `GET /api/catmonitor?view=alerts` | Private forecast/alert feed; the compatibility monitor reads without triggering a refresh |
| `POST /api/catmonitor` | Save a profile, dated body/weight measurement or correction, actual maintenance event or preferences |

The old `/api/check` and `/api/airpet` GET routes redirect to the shared device entry point. `POST /api/catmonitor` requires `X-Catmonitor-Action: 1`, JSON, the current revision and a same-origin request. Saves support stable record IDs and optional request IDs; clients do not automatically retry a timed-out mutation.

## Background telemetry refresh

`api/monitor.mjs` uses a private Vercel Schedules trigger and calls the existing telemetry reader hourly. It has no public HTTP route and does not operate devices or send email. A conditional private-storage lease coordinates scheduled invocations, and bounded execution receipts prevent duplicate runs. Interactive refreshes retain their freshness check. The compatibility email monitor reads the saved alert feed without `refresh=1`; it does not create another vendor refresh loop.

The production worker has completed a refresh with no provider errors. After future deployments, verify the schedule and its execution history in Vercel. The official [Schedules CLI](https://vercel.com/docs/cli/schedules) supports `vercel schedules inspect catmonitor-refresh --json`, `vercel schedules invoke catmonitor-refresh`, and `vercel schedules executions list catmonitor-refresh --since 1h --json`. A successful build alone is not proof of a completed refresh.

## Notifications and boundaries

The existing ChatGPT/Gmail care-alert automation is preserved. It reads `GET /api/catmonitor?view=alerts` through the owner’s authenticated Vercel connector against an immutable, platform-protected compatibility deployment. The private hourly worker refreshes the shared saved data; the monitor checks freshness before using that feed. The verified compatibility read returned a successful, fresh alert response. The established alert preferences, email destination and deduplication behavior remain in the private automation, and dashboard links point to the canonical custom hostname.

Set `CATMONITOR_EXTERNAL_MONITOR_ENABLED=true` and `CATMONITOR_EXTERNAL_MONITOR_CHANNEL=vercel-protected-compatibility` only for this verified connection. Without the channel flag, an enabled legacy monitor behind the new application boundary is reported as `private_connection_required`. A configured or scheduled status is not proof that an individual email was delivered.

This compatibility path still depends on ChatGPT/Gmail, retention of the protected deployment, and valid connector/storage credentials. Deleting that deployment or rotating required credentials can stop alerts; retarget and verify the monitor when making those changes. Its deployment URL, identifiers, account addresses and credentials are runtime configuration and are not included in the repository. The owner’s email and in-app switches can independently pause future messages. See [the notification-monitor runbook](docs/notification-monitor.md) for the general delivery workflow.

All vendor actions are allowlisted. Accepted delivery, confirmed state and uncertain outcomes are distinct. Physical operations are not deployment smoke tests. Firmware installation, device removal, factory reset, sensor disabling, RFID rebinding and unverified emptying commands are not exposed. See [device-control scope](docs/device-controls.md).

The integration uses independently documented vendor protocols, not an official vendor partnership. Provider interfaces can change. The tests cover protocol frames, state eligibility, read-only session recovery, action serialization, persistent-write conflicts, forecast behavior and diet-calculation safeguards.

