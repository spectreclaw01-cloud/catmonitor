# Device controls and verification scope

This dashboard is private and uses the owner's existing shared secondary accounts. Device credentials and cloud sessions stay on the server. Reading capabilities or opening a confirmation sheet does not send a physical operation.

## AIR PET / Meowant MW-SC09

The supported live protocol includes MQTT/protobuf/RISP state queries and a bounded set of motion commands. A current state query must establish eligibility before a motion request is sent. A successful state query does not prove that every physical command has been exercised.

| Dashboard action | Request and eligibility |
| --- | --- |
| Clean now | Source-verified operation command; a fresh state query on the same live connection must report Standby. |
| Spread litter flat | Source-verified leveling command; requires Standby. |
| Pause / Resume | Work mode must identify a supported cleaning or leveling cycle and the corresponding running/paused state. |
| Automatic cleaning | Enable/disable and set the delay after a cat leaves; the bridge accepts 1–60 whole minutes. |
| Child lock | Lock/unlock physical buttons; switch type 0 and readback `controlBoardSwitch`. |
| Shake mode | Switch type 6 and readback `litterType`; requires advertised capability type 4. |
| Do Not Disturb | Create/update a quiet period using the current actual period ID. |
| Indicator auto-off | Create/update the light-off period; requires advertised capability type 3. |
| Cleaning schedules | Add, edit, enable/disable, or delete a machine-clock cleaning time. Existing IDs and duplicate times are checked again before a write. |
| Waste drawer emptied | Reset the usage counter after physical emptying; this is not a litter-emptying cycle. |
| Deodorant reminders | Enable/disable replacement reminders. |
| Deodorant block replaced | Record physical replacement, then read the status. An unchanged valid reading is reported as accepted rather than a confirmed reset. |

Cleaning schedules, quiet periods, and indicator periods use the device's reported clock and offset, which may differ from the household timezone. The bridge does not silently change the machine timezone or convert those inputs to Los Angeles time. Epoch-based visit history continues to display in `America/Los_Angeles`.

The API accepts normal and overnight periods. The bridge requires different start and end times because the vendor meaning of equal times has not been established. It does not invent weekday fields or a maximum timer count. Edit/delete timer controls appear when actual timers exist.

No guessed emptying, rise/drop, factory-reset, firmware-install, or occupancy-sensor-disable command is exposed. The manual's full-litter emptying procedure requires a physical emptying board; it is not interchangeable with a remotely inferred opcode.

## PETLIBRO One RFID / PLAF301

Supported PLAF301 feeders expose online status and their available settings through a fresh capability check. Supported actions are manual feeding; opening the bowl lid; recurring schedule enable/pause; choosing whether remaining meals run today; adding/editing/deleting feeding plans; enabling/pausing an individual plan; skipping/restoring one meal today; lid mode, closing speed and delay; sound, volume, display visibility, display text and icon; and desiccant replacement reset.

Manual amounts are integer device portions, bounded by the verified vendor range of 1–48. One portion is a dispensing volume, not a measured mass or calorie value. The editor shows changes to daily or weekly recurring portions. It preserves untouched plan flags, audio settings, pet associations, and timezone.

A REST response may report `KEEP_CLOSE` for a lid. The pinned REST integration only defines `CUSTOM` and `KEEP_OPEN` as selectable modes, so the dashboard requires an explicit supported choice and never silently substitutes one for the reported value. A separate local-MQTT implementation labels `KEEP_CLOSE` as Always Closed, but that does not establish the REST behavior.

The vendor's `todayNew.allSkipped` aggregate is not treated as a persistent user-selected switch. Today-only actions require an explicit choice. A successful request is accepted unless its actual effect has a verified readback.

## Request and result handling

All dashboard reads and controls use a shared server-function entry point. Legacy data routes redirect to it. The action endpoint accepts only allowlisted providers, action names, device references, and parameter fields. Same-origin JSON and an explicit confirmation flag are required. The private Vercel deployment remains the authentication boundary.

Duplicate request IDs are coalesced within a warm process; this is not a distributed exactly-once guarantee. Overlapping AIR PET live sessions are blocked within that process, and the UI disables commands during a live read or pending action. Neither client nor adapter automatically resends a physical action.

Results distinguish **accepted**, **confirmed**, and **uncertain**. A delivery receipt does not prove a completed clean, a started clean does not mean the cycle has finished, and an accepted feed request does not prove food was dispensed. Lost responses direct the owner to check current state before trying again.

The implementation was verified with synthetic unit tests, exact protocol vectors, live read-only device checks, and browser form/cancel checks. No feeding, cleaning, leveling, setting mutation, or schedule change was used as a deployment smoke test. The saved verification JSON files record the actual checks and their limits.

## Protocol evidence

- [AIR PET live protocol reference](https://github.com/Abbondanzo/ha-meowant/blob/main/API.md): IM setup, MQTT/protobuf/RISP frames, CRC, operation modes, state replies, receipts, and acknowledgements.
- [UBPET integration](https://github.com/CrazzyBerg/upet-hass/tree/main/custom_components/ubpet): documented REST auto-clean and maintenance settings.
- [Pinned PETLIBRO integration](https://github.com/jjjonesjr33/petlibro/tree/132e68d22898467b6b7da9db46e1d8da056a0d31/custom_components/petlibro): API payloads, field bounds, schedule handling, and One RFID settings.
- AIR PET Android package `com.yibainetwork.airpet`, version 2.1.9 (730), base APK SHA-256 `705cf38e0d397425b47332b2893e890eb9068a90387763705266c9362cca0a2f`, inspected statically: `CatBoxService` (`sf.c`), `SwitchBean`, `TimePeriodTaskBean`, `TimeTaskBean`, `TaskDeleteBean`, `DeodorizationBody2`, key-lock and shake coroutines, and their repository/conversion implementations. These establish the additional REST endpoint methods, request types, polarity, IDs, and readback fields. No APK or native protected code was executed.
- The MW-SC09 manufacturer manual describes the manual cleaning, leveling, child-lock, shake, and physical emptying-board procedures.
