# Bathroom activity and weight context

The dashboard presents records that the connected litter box reports. Its bathroom summary does not classify a visit as a bowel movement or urination. It does not infer hydration, constipation, urinary obstruction, food absorption, or an appropriate calorie reduction from visit frequency or duration.

## Identity and coverage

The AIR PET adapter emits a confirmed visit only for its verified type-3 record mapping. A per-cat summary additionally requires a vendor-assigned cat identity and exactly one matching saved profile. Unassigned events, other event types and events for an unmapped identity remain separate. Weight, time of day, size and household order cannot establish identity.

The summary deduplicates records, rejects invalid/future timestamps, and reports observed counts for the last 24 hours, previous 24 hours and last seven days. These are rolling windows, not local calendar days. The previous-window difference describes a change in received records; it is not a clinical finding. Valid recorded duration is displayed in seconds without assuming time spent eliminating.

Vendor history pages are bounded and can miss records between polls. A page with fewer records than its limit does not prove complete coverage. The UI therefore labels coverage partial, includes the latest history timestamp, and identifies unavailable or stale records. The two-hour stale threshold is an operational display policy, not a medical rule. Zero received events must not be represented as proof that a cat did not urinate or pass stool.

## Weight and feeding

The bathroom summary and diet calculator are separate. To enter the weight trend, a device reading must also pass the weight importer: explicit owner opt-in, confirmed units, exact vendor identity, a recent independent scale baseline, and a plausibility check. An app profile weight or an unidentified device observation is not a fresh body-weight measurement.

Diet intensity changes the calculator's bounded review policy. Bathroom counts never change calories, portion amounts or feeder schedules. Changing the number of meals redistributes a supported daily calorie budget. Physical feeder changes remain explicit owner actions.

## Clinical context

Body weight, body condition, muscle condition, diet and medical history belong together in a nutritional assessment. In particular, a urinary diet and a history of obstruction need an individualized veterinary feeding plan. If an owner observes straining with little or no urine, that is a reason for immediate veterinary assessment, regardless of the dashboard's recorded visit count. The app does not diagnose this from sensor activity.

Primary references:

* [AAHA Nutrition and Weight Management Guidelines](https://www.aaha.org/wp-content/uploads/2021/06/new-2021-aaha-nutrition-and-weight-management-guidelines-with-ref.pdf).
* [Cornell Feline Health Center: feline lower urinary tract disease](https://www.vet.cornell.edu/departments-centers-and-institutes/cornell-feline-health-center/health-information/feline-health-topics/feline-lower-urinary-tract-disease).
