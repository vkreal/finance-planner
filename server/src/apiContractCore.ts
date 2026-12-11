import { z } from "@hatch/space-sdk";
import { NW_PROPERTY_KINDS } from "./nwCore";
import { seedRothInputs } from "./rothSeed";
import type { PlaygroundYearInputs } from "./rothOptimizer";

/* ---------------- API contract core (model-friendly API) ----------------
   The pieces of the published action contract that the accuracy
   fixtures pin directly, extracted from actions.ts so the
   fixtures can pin the EXACT schemas and strings the actions
   publish without importing actions.ts (which imports the
   fixture suites for the self-check action — the same reason
   rothUiStateCore / rothRevisionCore / restoreCore exist).
   actions.ts imports everything here and re-uses it verbatim:
   there is one definition of each shape, and it lives here. */

// The six spending draw orders, as the keys the tax engine
// defines (server/src/taxEngine.ts DRAW_ORDER_OPTIONS).
export const DRAW_ORDER_KEYS = [
  "taxable-pretax-roth",
  "taxable-roth-pretax",
  "pretax-taxable-roth",
  "pretax-roth-taxable",
  "roth-taxable-pretax",
  "roth-pretax-taxable",
] as const;

export const rothFilingStatus = z.enum(["mfj", "single", "hoh"]);

/* Round-7 fix R7-3 (defect K-2/A-1): bracketTopPct input
   integrity. The only bracket tops a ceiling may name are the
   seven federal ordinary rates the law tables carry. Before
   this fix any number validated, and an unsupported value
   (13, 22.5) priced as NO ceiling at all — the cap lookup
   missed the rate table and the fill ran unbounded while the
   label still claimed a bracket top. This field schema is the
   ONE definition every public path that accepts ceilings
   uses (the writers' shared ceilings object, the strict
   compute ceilings, scenario overrides, and the Monte Carlo
   check score below): null stays valid (no fill), each
   supported rate is accepted, and anything else is rejected
   with a validation error naming the supported values. */
export const SUPPORTED_BRACKET_TOP_PCTS = [10, 12, 22, 24, 32, 35, 37] as const;
export const bracketTopPctField = z
  .number()
  .nullable()
  .refine(
    (v) =>
      v == null ||
      (SUPPORTED_BRACKET_TOP_PCTS as readonly number[]).includes(v),
    {
      message:
        "bracketTopPct must be one of the supported federal bracket rates (10, 12, 22, 24, 32, 35, 37) or null (no fill).",
    },
  );

/* Round-7 fix R7-5 (item K-1): the IRMAA tier-cap semantics
   the contract publishes. The behaviour this text describes
   is the shipped behaviour — the fill sizer (fillConversion),
   the settlement compliance checker (respectsCeilings), and
   the harvest predicate all measure MAGI against the same
   irmaaTierUpTo boundary — this constant only makes the
   contract state it. */
export const IRMAA_TIER_CAP_SEMANTICS =
  "irmaaTierCap N means the year's MAGI must not exceed the TOP of IRMAA tier N for the filing status and law year (2026 MFJ: tier 0 → $218,000, tier 1 → $274,000, tier 2 → $342,000, tier 3 → $410,000, tier 4 → $749,999 MFJ / $499,999 single, tier 5 → no cap). The conversion sizer targets that same MAGI ceiling the compliance checker measures, accounting for the settlement's gains feedback, so a capped year's priced MAGI lands at or under the tier top whenever a conversion at or above $0 can achieve it.";

/* Build E: the IRMAA lookback-status semantics the contract
   publishes. The behaviour this text describes is the
   shipped behaviour (the lookback record in
   simulateRothPlan, taxEngine.ts, and the work-year seed
   rollWorkYears builds in workYears.ts) — this constant
   only makes the contract state it, including the SSA-44
   scope limit. */
export const IRMAA_LOOKBACK_SEMANTICS =
  "IRMAA lookback (Medicare income-related monthly adjustment amounts): a premium year's IRMAA tier and surcharge are determined from the tax return filed two years earlier — the premium year's MAGI plays no part in its own surcharge — using the filing status on THAT return, not the premium year's filing status (SSA POMS HI 01101.010 and HI 01101.020; 20 CFR 418.1135). The plan march records every priced year's MAGI together with the filing status that year was priced under, and a premium year's tier is read from the tier table for the LOOKBACK year's recorded status, at the premium year's law row (the tier amounts and premium amounts remain the premium year's). The consequence that matters: after a spouse's death, the two premium years whose lookback returns were filed jointly are still graded on the joint table — a $400,000 joint return is tier 3 on the joint table even when the premium year is a survivor year filed single (on the single table the same MAGI would be tier 4) — and only premium years whose lookback return was itself filed single are graded on the single table. Plan-year rows surface the lookback each premium year was graded on (paidSourceYear, paidSourceMagi, and paidSourceFilingStatus on the year detail's irmaa block). WORK YEARS: the work years priced before a plan's retirement march starts (the salary years of the work-years roll, and any pre-retirement years the march itself prices) are recorded in the same lookback record with their own priced MAGI and filing status, so a household retiring near 65 has real work-year lookbacks for its first premium years — a rolled plan whose march starts at the quit age carries those work years as its lookback seed (irmaaLookbackSeed on the engine inputs, built by the roll from its own priced lines), and a premium year with no recorded lookback at all (its source year predates every priced year and no seed covers it) prices $0 of IRMAA with a null paid tier, as before. SCOPE — SSA-44 REDETERMINATION NOT MODELED: the engine prices SSA's DEFAULT determination from the lookback return. SSA permits a beneficiary whose income has fallen after a life-changing event — a spouse's death among them — to request a new determination on more recent income (Form SSA-44), which can lower or eliminate a survivor's surcharge sooner than the two-year lookback rolls past the joint returns; that redetermination is NOT modeled, no input requests it, and no priced figure assumes it will be granted, so a survivor plan's IRMAA in the first two premium years after a death is the default-determination figure, potentially higher than what an approved SSA-44 would charge. ENGINE REVIEW 6 — MISSING LOOKBACK IS UNKNOWN, NOT A COMPUTED ZERO: the $0 in a premium year with no recorded lookback is an unavailable computation, not a computed $0 surcharge — nothing in the priced figures alone distinguishes it from a year whose lookback MAGI genuinely prices tier 0. Every plan-year row now carries irmaaSurchargeKnown (false exactly when someone is on Medicare in the year and no lookback entry exists for year − 2; true when nobody is on Medicare or an entry exists), the year detail's irmaa block carries lookbackYear (the premium year minus 2), lookbackAvailable, and surchargeKnown, and the plan result carries irmaaLookbackMissingYears, the premium years whose surcharge is unknown. The compare and funding rows and the AI adapter's scenario summaries and yearly rows carry the same flags and lists, and the adapter warns whenever a scenario has a missing year, so a missing lookback never silently becomes a trusted zero-cost assumption in an AI recommendation. CALLER-SUPPLIED RETURNS: a caller may supply prior-year filed returns explicitly — the engine's irmaaLookbackSeed (a list of {year, magi, filingStatus}, in cents on the saved shape, in dollars on the plan inputs) and the AI adapter's priorYearMagi input (dollars) — and a premium year whose lookback year matches a supplied return is graded from that return's MAGI and filing status — but only for years the march does not itself price: a priced year always wins its own year (the march overwrites any supplied return for a year it prices, as the work-years roll does for a priced work year), so a supplied return grades the lookback only for years outside the priced span. Supplied returns are taken exactly as given and are never inferred from current balances, current income, or retirement spending; an omitted seed leaves the pre-existing $0-with-null-tier pricing, now flagged unknown. The work-years roll merges a caller seed under its own priced lines: a priced work year wins its year, and supplied returns fill only the years the roll does not price, which also covers a quit age with no work years at all. A premium year whose lookback year predates every priced year and no seed covers it stays unknown, and the December projection console prices no IRMAA payable at all (a pre-existing scope boundary, not changed by this version).";

/* Round-7 fix R7-4 (defect 2.2): the ceiling-breached
   indicator. The behaviour this text describes is the
   shipped behaviour (taxEngine's settlement: after the
   re-solve loop, a final clamp bisects the conversion
   against the final priced figures until the year complies
   or the conversion reaches $0; a breach that remains at
   conversion $0 is disclosed, never silently shipped). */
export const CEILING_BREACHED_SEMANTICS =
  "Ceiling breached (ceilingBreached): when a plan year carries a switched-on ceiling (a bracket fill, the 0% capital-gains space, an IRMAA tier cap, a custom MAGI cap, or the ACA cliff cap) and the year's FINAL priced figures still exceed that ceiling after the settlement has reduced the year's conversion as far as $0, the year is flagged: ceilingBreached is true on the plan-year rows (runPlanYearDetail) and on the funding rows (runRothFunding), both booleans. A flagged year means the breach comes from income the conversion cannot control — the year's draws, RMD, or other mandatory income alone exceed the ceiling — not from the fill. Years with no ceiling switched on, and years whose final figures respect every switched-on ceiling, carry ceilingBreached false. settlementConverged is a different statement: it reports only that the settlement iteration reached an exact fixed point, and is never a claim of ceiling compliance — a year can be settlementConverged and ceilingBreached at once.";

/* HSA owner (core engine review 2026-11-21, S-4): the
   convention describeApi publishes. The behaviour this text
   describes is the shipped behaviour (hsaOwnerAge in
   taxEngine.ts) — this constant only makes the contract
   state it, including the default and the remaining
   single-pool limitation. */
export const HSA_OWNER_SEMANTICS =
  "HSA owner (hsaOwner on the Roth inputs): whose HSA the single pooled hsaCents balance is, for one purpose — the age the §223(f)(4) 20% additional tax on a non-qualified HSA distribution reads when the last-resort HSA leg pays a year's tax bill. The balance itself stays one pool; there is no per-owner HSA split, and no spending draw ever comes from the HSA. Values: \"primary\", \"spouse\", or null. Null (including a record written before the field existed, and an omitted key on a compute payload) means the owner is NOT ESTABLISHED and the gate keeps its legacy convention exactly: the primary's age while both spouses are alive, the survivor's age once a survivor scenario's balances have combined — an untouched plan prices bit-identically to before the field existed. \"spouse\" gates on the spouse's age while both spouses are alive, falling back to the primary's age when no spouse birth year is entered (never an invented age); \"primary\" gates on the primary's age. In survivor years the survivor owns the combined pool whichever spouse held it before, so the gate always reads the survivor's age there. The owner is never inferred — not from the Net Worth snapshot bucket, not from either spouse's age. Limitation: a household where EACH spouse holds an HSA still prices one pooled balance under one owner's age; enter the owner of the balance the pool represents.";

/* Harvest residual + funding residue (core engine review
   2026-11-21, S-2 + S-6): the observability conventions
   describeApi publishes. */
export const HARVEST_RESIDUAL_SEMANTICS =
  "Harvest tax-delta diagnostic (harvestTaxResidualCents / harvestTaxConverged / harvestTaxIterations / harvestTaxStopReason on the compare per-year readouts, the funding rows, and the plan-year detail rows): when gain harvesting creates tax, that tax delta is paid through its own fixed point — the payment legs' income re-prices the delta until the assumed and priced deltas agree. harvestTaxResidualCents is the committed round's SIGNED residual in integer cents, priced delta minus the assumed delta the debit chain paid against: positive is priced tax the chain underpaid, negative is an overpayment. harvestTaxConverged is true when the residual is within the iteration's 1-cent tolerance, including years with no harvest or no positive delta (residual 0, stop reason \"no-tax-delta\"); the other stop reasons are \"converged\", \"repeated-delta\" (a cycle), and \"iteration-limit\". A residual beyond tolerance is settled, never discarded: a positive one joins the year's unpaidTax, a negative one offsets the chain's unpaid remainder and refunds any excess into Taxable. The candidate-integrity verdict carries maxHarvestTaxResidualCents, judged by the same 2-cent tolerance as the settlement-mismatch components; it is always finite — a non-finite harvest residual (or a finite one past the cap) reports the cap Number.MAX_SAFE_INTEGER, never Infinity, with the invalid verdict and its reason unchanged. FUNDING RESIDUE (fundingResidueCents / fundingResidueReconciledInto on the funding rows): the row's signed pre-reconciliation residue in integer cents (totalNeedCents minus the thirteen sources, spendShortfallCents, and unpaidTaxCents) and the source field the at-most-10-cent reconciliation absorbed it into, or null when no reconciliation fired. The cash identity and source fields are unchanged; the residue is surfaced so a systematic small break is visible instead of absorbed silently.";

/* Replay payload (core engine review 2026-11-21, gap (a)):
   the convention describeApi publishes. */
export const REPLAY_PAYLOAD_SEMANTICS =
  "Replay payload (replayPayload on every runRothCompare response, ok:false included): a complete JSON-serializable record of what the run priced from, sufficient to reproduce the pricing exactly under the same engine and law stamps. It carries payloadVersion (1), base (the resolved base saved shape — balances explicit as resolved, threaded transients included), scenarios (names and overrides as passed), baselineName, startYear (the year the run priced from, never re-derived from the wall clock on replay), taxReturnActuals (the stored actuals the blank-yield fallback derived from, or null), provenance (apiContractVersion, engineVersion, lawYear, lawYearsAvailable), and effectiveInputs (each scenario's merged saved shape, one per scenario on a refused run too). The run snapshots its inputs at entry (base, scenarios, and actuals deep-cloned once, every getter and proxy property read exactly once) and prices and records from the snapshot only. Entry validation then validates the snapshot against the same field catalogue replay validation enforces — base and overrides saved-shape field types and finiteness, ceilings and array-entry shapes, scenario names and overrides objects, baselineName, startYear, tax-return actuals, and provenance stamps — with only the priced-default allowances construction canonicalizes exactly (missing keys, null balances, partial ceilings, filled or dropped array entries, caller extras, undefined as absent); a garbage-typed, non-finite, alien-enum, null-entry, or non-array shape refuses ok:false at entry, nothing priced, never throwing or silently mispricing, and its payload records the garbage encoded (a marker string where JSON cannot carry the value faithfully, as with NaN, Infinity, or a BigInt) so replay refuses the same payload naming the defect with the identical payload carried. Provenance is both-null-or-both-set: an omitted or null provenance, or one whose contract/engine stamps are both absent or null, records both stamps null (unasserted); a partial provenance — exactly one stamp present, or a non-object provenance — refuses at entry recording the missing stamp null, and replay validation refuses the resulting mixed-null pair with the identical payload whether or not expected stamps are supplied. A finite, correctly-typed value prices exactly as before, however extreme — entry validation makes no range check beyond the catalogue; a shape that passes it but fails inside the engine, or inputs that cannot be read at the snapshot, likewise refuse ok:false with a payload replay refuses identically. Construction canonicalizes to the values the run priced with, so no genuine payload is refused on replay: a missing required saved-shape key in the base or an effective shape records the null it priced as; a resolved balance still null at construction (no snapshot to follow — it priced $0) is recorded as the explicit $0 in the base and in each effective shape, while an overrides null clear keeps its null in the scenarios list and shows the explicit $0 in its effective shape; array entries record their priced defaults for missing keys, and an entry the pricing sanitizer drops (an unusable schedule step or IRMAA seed, a year-less education entry) is dropped rather than repaired by guessing, while a taxable tier with no basis percentage has no priced default — entry validation refuses the run naming the missing key and replay validation refuses the payload the same way; a ceilings object records its priced defaults for absent or null fields; partial tax-return actuals record the four stored fields with absent lines null. The saved-shape blocks carry exactly the saved-shape keys, nested ceilings and array-entry keys included (caller extras on the base or overrides objects are not carried), and the payload is deep-cloned at construction, so later mutation of the request objects cannot alter it. runRothCompare is compute-only and writes nothing: the payload is returned for the caller to persist if it wants a replayable record; the server does not store it. Replay (replayRothCompare) is clone-first and exact: the payload must be plain JSON data (plain objects, arrays, strings, booleans, null, finite numbers; no accessors, symbol or non-enumerable keys, __proto__ / constructor / prototype keys, or cycles), and the clone is built by scanning property descriptors before anything serializes the caller's object, so accessors, toJSON, and proxy get traps are never invoked and validation and pricing read only the scanned clone. The clone must carry exactly the eight top-level keys (payloadVersion 1, base, scenarios, baselineName, startYear, taxReturnActuals, provenance, effectiveInputs); startYear a finite number (the year the run priced from, whatever finite year the direct engine was handed); scenarios an array of exactly { name, overrides } with string names matched to their effective inputs by position (empty and duplicate names price exactly as the run priced them, the baseline being the first scenario of its name); baselineName a string or null; base, each overrides patch, and each effective saved shape carrying only saved-shape fields, each value of its field's JSON type (finite number or null, boolean or null, a fixed enum string or null, an array of fixed-shape entries or null, or the ceilings object or null), with every required saved field present in base and effective shapes and the base's four resolved balances (pretaxCents, rothCents, taxableCents, hsaCents) explicit finite numbers; effectiveInputs one { name, saved } entry per scenario in order, each saved shape equal to the merged shape the base and that scenario's overrides rebuild; taxReturnActuals null or exactly the four stored fields (finite number or null, the year an integer or null); and provenance exactly { apiContractVersion (integer or null), engineVersion (non-empty string or null) — the two stamps both null or both set, a mixed-null pair refusing — lawYear (integer), lawYearsAvailable (integer years) }. Any defect refuses in the same ok:false shape with the reason naming the defect, nothing priced, and replay never throws on a doctored payload. A refused run's payload replays to a consistent ok:false refusal with the identical payload: an empty scenarios list, a baseline naming no scenario, and a merged shape with no primary birth year reprice to the run's own refusal, an entry-validation refusal refuses in replay shape validation naming the recorded defect, and a non-finite-guard or engine-failure refusal reprices into the same refusal. A payload that is not plain JSON data, or not an object at all, is refused with a sanitized placeholder in replayPayload instead of a raw clone that would silently drop the offending values, and the reason says so; a shape defect in plain JSON data carries the scanned clone unchanged. It then validates the payload's law stamps (lawYear and lawYearsAvailable) against the current law tables and refuses — ok:false, a reason naming the mismatch, the payload carried unchanged, nothing priced — when they differ, and likewise refuses when caller-supplied expected contract/engine stamps differ from the payload's stamps; the expected stamps are snapshotted exactly once, and the snapshot is both what validation compares and what the repriced payload records, so a getter cannot present one stamp to validation and another to the record. The law-stamp check is stamps-vs-stamps only: it does not detect a content change inside a law row that keeps the same year stamps — the engine stamp is the guard against that (a law-content change ships under a new engineVersion, caught by the expected-stamps check), so a caller that needs that protection supplies the expected stamps. With matching expected stamps the replay reprices exactly and the returned payload is identical to the one replayed; with no expected stamps supplied, the replay still reprices under the validated current law but the returned payload restamps apiContractVersion and engineVersion null rather than carrying the payload's old stamps onto the new pricing as if they were current.";

/* ---------------- ACA household schedule ----------------
   The saved-shape field for the household schedule (MULTI-STEP
   ACA HOUSEHOLD SCHEDULE build): an ordered list of steps,
   each { fromYear, householdSize } — from fromYear on, the
   ACA household size is that step's size, until a later step
   replaces it. Defined ONCE here, like bracketTopPctField
   and rothBalanceField, and referenced by rothInputFields
   in actions.ts (and, in its own lenient form, by the
   UI-state lab dials), so the fixtures pin the EXACT schema
   the writers enforce: integer years 1900–2200, integer
   sizes 1–20 (generic person counts), at most 40 steps,
   years strictly increasing (one size per year, in order).
   Null = no steps: the plan's acaHouseholdSize governs
   every year. The field REPLACES the old pair
   (acaStepDownYear / acaHouseholdSizeAfter): writers no
   longer accept or write the pair, and a stored record that
   still carries it is migrated by the readers — see
   ACA_HOUSEHOLD_SCHEDULE_SEMANTICS below. */
export const acaHouseholdStepField = z.object({
  fromYear: z.number().int().min(1900).max(2200),
  householdSize: z.number().int().min(1).max(20),
});
export const acaHouseholdScheduleField = z
  .array(acaHouseholdStepField)
  .max(40)
  .nullable()
  .superRefine((steps, ctx) => {
    if (steps == null) return;
    for (let i = 1; i < steps.length; i++) {
      const prev = steps[i - 1];
      const cur = steps[i];
      if (prev != null && cur != null && cur.fromYear <= prev.fromYear) {
        ctx.addIssue({
          code: "custom",
          message:
            "acaHouseholdSchedule step years must be strictly increasing — one household size per year, in year order.",
        });
        return;
      }
    }
  });

/* The household-schedule convention describeApi publishes
   (MULTI-STEP ACA HOUSEHOLD SCHEDULE build). The behaviour
   this text describes is the shipped behaviour
   (acaHouseholdSizeForYear / resolveAcaHouseholdSchedule in
   taxEngine.ts and the march in simulateRothPlan) — this
   constant only makes the contract state it. */
export const ACA_HOUSEHOLD_SCHEDULE_SEMANTICS =
  "ACA household schedule (acaHouseholdSchedule on the Roth inputs): an ordered list of steps, each {fromYear, householdSize}, that replaces the single step-down the plan inputs carried before this contract version (acaStepDownYear + acaHouseholdSizeAfter — both keys are gone from the saved shape, the compute payloads, and scenario overrides). WHICH SIZE GOVERNS A YEAR: the household size for a plan year is the householdSize of the LAST step whose fromYear is at or before that year; years before the first step — and every year when the schedule is null or empty — are governed by the plan's acaHouseholdSize. A survivor year is still a household of 1, as before. The governing size drives that year's 400%-of-poverty-line ACA cliff (4 × the federal poverty guideline for the governing size) and its applicable-percentage math. BENCHMARK SELECTION PER SIZE: the benchmark premium still keys on WHO is on the marketplace that year, not on size alone — when both spouses are on the marketplace the family benchmark applies only in a year whose governing size is 3 or more and a family figure is entered, and the couple figure prices the year otherwise (including every both-on year whose governing size has stepped to 2); a year with only one spouse on the marketplace prices the one-spouse figure at any governing size; household size never selects the benchmark by itself. CLIFF-CAP FAMILY-ONLY BEHAVIOR ACROSS STEPS: the era-aware cliff cap (ceilings.acaCliffCap with acaCliffCapFamilyOnly) defends the cliff only in years governed by the INITIAL size — the years before the schedule's FIRST step year. From the first step year on, the cap (and with it the cliff safety buffer, which applies in exactly the years the cap does) is off for the year, through every later step however many there are; the ACA credit itself is never gated — it is priced on the year's governing size and actual ACA MAGI in step years exactly as in initial-size years. Steps are generic: fromYear is a calendar year 1900–2200, householdSize a person count 1–20, step years strictly increasing, at most 40 steps; a step may raise the size as well as lower it, and a step dated after the plan's last year (or before its first) simply never governs (or always governs) — both price without error. MIGRATION: a saved record written before this build, carrying acaStepDownYear / acaHouseholdSizeAfter and no schedule, reads as the one-entry schedule [{fromYear: acaStepDownYear, householdSize: acaHouseholdSizeAfter}] (the after size falling back to acaHouseholdSize, then to 1, exactly as the old passthrough read it) beside its unchanged acaHouseholdSize, and prices bit-identically to the old pair in every year — same governing sizes, same first step year for the cliff-cap gate; the first save under this build writes the schedule and drops the old keys. A record with neither a schedule nor a step-down year has no steps, as before. COMPARE CANONICALIZATION (Prompt 14 build): when a compare scenario is built (buildCompareScenario, behind runRothCompare and the Monte Carlo stats), the BASE shape is canonicalized before the scenario's overrides merge over it — its schedule is resolved once (the migration synthesis above, for a base still carrying the legacy pair) and the resolved schedule is written back onto the base copy, with the legacy pair deleted. A scenario whose overrides do not mention the schedule therefore prices bit-identically to before, while an override that explicitly sets acaHouseholdSchedule to null (or an empty list) TRULY CLEARS the steps: no legacy pair survives on the canonical base for the resolver to fall through to. (Before this build the un-canonicalized merge let a clearing override be silently undone by the legacy pair on a raw, unmigrated base; the app's record path migrates records before compare, so no saved record ever priced that way.) The built scenario's returned saved shape is the canonicalized merged shape.";

/* The five balance keys' field schema, shared by every layer
   that carries a balance (the saved record's rothInputFields,
   the compute payloads, the scenario writers): integer cents,
   REQUIRED, null accepted. One definition, referenced by
   rothInputFields in actions.ts, so the base-layer omission
   rule the fixtures pin against rothBaseBalancesIn below is
   the rule the shipped schemas enforce. */
export const rothBalanceField = z.number().int().nullable();
export const rothBaseBalanceFields = {
  pretaxCents: rothBalanceField,
  pretaxSpouseCents: rothBalanceField,
  rothCents: rothBalanceField,
  taxableCents: rothBalanceField,
  hsaCents: rothBalanceField,
};
export const rothBaseBalancesIn = z.object(rothBaseBalanceFields);

/* The balance-semantics convention describeApi publishes
   (API follow-on 2, finding F9). The binding convention:
   a blank balance at the base layer means FOLLOW THE SNAPSHOT.
   The behaviour this text describes is the shipped behaviour —
   this constant only makes the contract state it. */
export const BALANCE_SEMANTICS =
  "Balance keys (pretaxCents, pretaxSpouseCents, rothCents, taxableCents, hsaCents) follow two different rules at two layers. At the base layer — the saved record and every compute action's base plan payload — each balance key is REQUIRED and nullable: an explicit null is a blank, and a blank means follow the snapshot — the balance resolves from the latest Net Worth snapshot's bucket subtotal for that bucket ($0 only when the snapshot has no value for that bucket) — while omitting the key fails validation. pretaxSpouseCents is the one exception: it has no snapshot bucket of its own. It is an explicit allocation carved out of the primary's snapshot-followed pre-tax amount — the primary's resolved pretaxCents is the snapshot Pre-tax subtotal minus pretaxSpouseCents — and a blank pretaxSpouseCents carves out $0. In scenario overrides (runRothCompare and runRothMonteCarloStats scenarios[].overrides) every balance key is optional instead: an omitted key inherits the base's already-resolved value, and an explicit null is NOT a blank — it is an affirmative what-if instruction that prices that balance at $0 for the scenario and is never re-resolved against the snapshot. One interaction: taxableExcludeCents subtracts from the snapshot-followed taxable pool only, and is inert beside an explicit taxableCents. One display-only key rides the same record shape: cashSetAsideCents — an amount of the snapshot's Cash bucket already spoken for (for example a college fund held in cash), required and nullable at the base layer like the fields above (null = blank = nothing set aside). It is NOT a balance and never prices: no plan input is derived from it and no scenario can dial it; it exists only so the Tax Plan view's Bucket 1 readout can show the Cash bucket's free remainder (the bucket less the amount set aside).";

/* The flexible-spending convention describeApi publishes
   (FLEXIBLE SPENDING build). The behaviour this text
   describes is the shipped behaviour (taxEngine's
   flexSpendingNeed) — this constant only makes the contract
   state it, in a December framing: the budget decision
   and the withdrawal that funds next year happen in one act
   as the year lands. */
export const FLEX_SEMANTICS =
  "Flexible spending (flexCutPct / flexFloorPct): plan fields, null on records that predate them. flexCutPct null or 0 is OFF and prices bit-identically to a plan without the fields. The rule runs on the household's own rhythm: each December, as the year lands, the plan sets next year's spending budget and makes the withdrawal that funds next year, in one act — so a year's budget is decided from the year just ended. When flexCutPct is set, the budget for a year whose PRIOR simulated year's applied return was negative is cut: the year's spending need becomes its base need reduced by flexCutPct percent, but never below flexFloorPct percent of the base need (flexFloorPct null reads as 80). The cut is a single level recomputed from the base need each year — consecutive down years do not deepen it — and spending restores to full in the first year after a non-negative year. The first simulated year is never cut. On a deterministic run (and at Monte Carlo volatility 0) the applied return is the plan's expectedReturnPct every year, so flex changes nothing unless that return is negative. A year's unfunded spending (spendShortfall) is always measured against that year's effective — post-cut — need.";

/* The protect-minimum convention describeApi publishes
   (cash-floor circle-back, description fix). The behaviour
   this text describes is the shipped behaviour (taxEngine's
   settleYear: the single capped sale in the tax channel) —
   this constant only makes the contract state it, including
   what the field does NOT do. */
export const PROTECT_MIN_SEMANTICS =
  "Protect-minimum taxable (protectMinTaxableCents) caps ONE sale in a year's settlement: when a plan pays its tax from Taxable (payTaxFrom \"taxable\"), the sale out of the combined taxable+cash pool that pays the year's tax bill — federal tax plus state tax plus IRMAA, after surplus income cash has paid first — is at most the pool balance minus the protect-minimum, measured on the pool balance at that point in the settlement, so that sale alone never takes the pool below the amount. The amount is a fixed nominal figure (it does not inflate), and a blank field prices as $0, which caps nothing. What the capped sale leaves unpaid is withheld from that year's conversion; the part the conversion absorbs is, before 59½, an early distribution and carries the 10% penalty, grossed up. Whatever the conversion cannot absorb is debited from Taxable below the protect-minimum, then from Pre-tax, then Roth — that overflow carries tax only, no penalty. It is NOT a guaranteed minimum balance: spending draws in the plan's draw order ignore it entirely, the unpaid-tax debits just described go below it, and a year can end with the pool under the protect-minimum. It also does NOT preserve cash: pool sales consume basis tiers highest-basis first, so the 100%-basis (cash) tier is sold first, and no setting of the field holds any cash back — in a circle-back sweep on a sample plan the pool and its cash tier ended at $0 with the field at $0, $50,000, $100,000, and $200,000 alike. On a plan whose pool stays far above the amount (a wide pool under cliff ceilings) it never engages: such a plan prices identically with the field at $50,000 or at $0.";

/* ---------------- Monte Carlo check score input ----------------
   The runRothMonteCarloCheck winner / doNothing input: the
   fields the client already holds from an optimizer score (the
   optScoreOut shape in actions.ts). Tightened to sibling
   strictness (API follow-on 2, finding F6), mirroring
   rothCeilings / rothInputFields exactly — integer cents stay
   integer cents, ages are whole ages 0–120, and the draw order
   must be one of the six engine keys (an unknown key used to
   fall back silently to the default order while the response
   kept the caller's winner name). The Social Security amounts
   are DOLLARS and may legitimately carry cents, so they are
   finite-and-nonnegative, never forced to integers. Every rule
   here accepts exactly what the client's toOptScore can emit
   (drawOrder via drawOrderKey, the cents fields via Math.round,
   integer claim ages and window stop ages). */
export const mcScoreIn = z.strictObject({
  name: z.string(),
  windowStopAge: z.number().int().min(0).max(120),
  guardrail: z.boolean(),
  bunching: z.boolean(),
  // Gain harvesting (build v56): carried from an optimizer
  // score so the check re-prices the same strategy. Optional
  // so a score built before the field existed still validates
  // (absence prices exactly as false).
  gainsHarvest: z.boolean().optional(),
  ceilings: z.strictObject({
    bracketTopPct: bracketTopPctField,
    irmaaTierCap: z.number().int().nullable(),
    ltcgZeroCap: z.boolean(),
    acaCliffCap: z.boolean(),
    // Optional (absence = false), like the compute ceilings.
    acaCliffCapFamilyOnly: z.boolean().optional(),
    magiCapCents: z.number().int().nullable(),
    acaCliffBufferCents: z.number().int().nullable(),
  }),
  claimPrimaryAge: z.number().int().min(0).max(120).nullable(),
  claimSpouseAge: z.number().int().min(0).max(120).nullable(),
  ssPrimaryAnnual: z.number().finite().nonnegative(),
  ssSpouseAnnual: z.number().finite().nonnegative(),
  drawOrder: z.enum(DRAW_ORDER_KEYS),
});
export type McScoreIn = z.infer<typeof mcScoreIn>;

/* ---------------- Playground single-year input ----------------
   The runPlaygroundYear request (API follow-on 2, finding
   F20): validation REJECTS rather than clamps. Money dials are
   finite and nonnegative — a negative amount fails validation
   instead of being silently clamped to $0 — except
   otherOrdinary, which keeps its sign by design (a loss is
   legitimate). taxYear is bounded 2000–2100 (the 2027
   paste-loader flow stays valid); stateRatePct mirrors the
   plan inputs' 0–100 bound, the same rejection
   parsePlaygroundPaste already applies to pastes. */
export const playgroundYearIn = z.object({
  taxYear: z.number().int().min(2000).max(2100),
  filingStatus: rothFilingStatus,
  agePrimary: z.number().int().min(0).max(120),
  ageSpouse: z.number().int().min(0).max(120).nullable(),
  onMedicarePrimary: z.boolean(),
  onMedicareSpouse: z.boolean(),
  interest: z.number().finite().min(0),
  ordinaryDividends: z.number().finite().min(0),
  otherOrdinary: z.number().finite(),
  taxExemptInterest: z.number().finite().min(0),
  ssPrimary: z.number().finite().min(0),
  ssSpouse: z.number().finite().min(0),
  conversion: z.number().finite().min(0),
  stockSold: z.number().finite().min(0),
  stockBasis: z.number().finite().min(0),
  qualifiedDividends: z.number().finite().min(0),
  pretaxBalance: z.number().finite().min(0).nullable(),
  // The spouse's own prior-Dec-31 pre-tax balance (N-1,
  // engines review round 2): OPTIONAL so payloads from
  // before this build keep validating — absent prices
  // exactly as before (no spouse balance, no spouse RMD).
  // When supplied, the spouse's RMD is computed on the
  // spouse's own clock beside the primary's, exactly as
  // the Playground's own dials price it. (The Playground
  // has carried this balance on its dials and in its paste
  // payload since the split-balance build; the request
  // schema never accepted it, so the action could not
  // price a spouse RMD at all before this build.)
  pretaxBalanceSpouse: z.number().finite().min(0).nullable().optional(),
  spouseSoleBeneficiary: z.boolean(),
  // The reciprocal beneficiary fact (N-1): OPTIONAL so
  // payloads from before this build keep validating —
  // absent prices exactly as null (not established). The
  // primary is the sole beneficiary of the SPOUSE's
  // pre-tax accounts; it ALONE selects the spouse's RMD
  // table (Joint and Last Survivor when the primary is
  // more than 10 years younger, Uniform otherwise).
  // spouseSoleBeneficiary above states the opposite
  // direction and selects only the primary's table.
  primarySoleBeneficiaryOfSpouse: z.boolean().nullable().optional(),
  acaHouseholdSize: z.number().int().min(1).max(20).nullable(),
  acaBenchmarkAnnual: z.number().finite().min(0).nullable(),
  stateRatePct: z.number().finite().min(0).max(100),
  // State of residence (T3 build): OPTIONAL so payloads from
  // before this build keep validating — absent prices the
  // flat stateRatePct exactly as before. "WA" prices
  // Washington's capital-gains excise instead of the flat
  // rate; "other" is the explicit flat-rate choice.
  residenceState: z.enum(["WA", "other"]).optional(),
  // Itemized deductions (T5 build): OPTIONAL so payloads
  // from before this build keep validating — absent prices
  // the standard deduction exactly as before. The four
  // components (dollars) price through the shared
  // greater-of rule; negative amounts fail validation like
  // every other money dial here.
  itemizedMortgageInterest: z.number().finite().min(0).optional(),
  itemizedSaltPaid: z.number().finite().min(0).optional(),
  itemizedCharitable: z.number().finite().min(0).optional(),
  itemizedOther: z.number().finite().min(0).optional(),
  // Education students (T6 build): OPTIONAL so payloads
  // from before this build keep validating — absent prices
  // no credits exactly as before. Each entry is one of the
  // year's students: qualified expenses in dollars
  // (negative fails validation like every other money dial
  // here) and the household's AOTC-eligibility mark.
  educationStudents: z
    .array(
      z.object({
        expenses: z.number().finite().min(0),
        aotcEligible: z.boolean(),
      }),
    )
    .max(12)
    .optional(),
  // Annual spending (build v126, "enough for the year"):
  // OPTIONAL so payloads from before this build keep
  // validating — absent prices the year exactly as before,
  // with no comparison shown. The year's annual spending in
  // CENTS (the Tax Plan record's annualSpendingCents); the
  // engine compares it against the cash left after health
  // premiums (R3-M3 — the spending excludes premiums, so
  // the comparison charges the net premium first; identical
  // to the cash left after tax when no premium prices) and
  // never prices it into the tax.
  annualSpendingCents: z.number().int().min(0).nullable().optional(),
  // ACA reconciliation facts (build v193, re-audit round 3
  // SHOULD-4): OPTIONAL so payloads from before this build
  // keep validating — absent prices the year exactly as
  // before, with the premium credit treated as fully
  // advanced (netTaxBill = total tax less the refundable
  // education credit). When aptcTaken is supplied (the
  // advance premium credit actually taken, dollars), the
  // pricer prices the year's filing settlement as its net
  // tax bill — total tax less the credit still due, plus
  // any excess advance credit to repay, less the
  // refundable education credit — on the final allowable
  // credit (the priced credit capped at
  // acaEnrollmentPremiumAnnual when supplied, less
  // acaCoverageReduction), so cashLeftAfterTax is the
  // cash left after that settlement: the same figure the
  // December console reports for the same year and facts.
  aptcTaken: z.number().finite().min(0).optional(),
  acaEnrollmentPremiumAnnual: z.number().finite().min(0).nullable().optional(),
  acaCoverageReduction: z.number().finite().min(0).optional(),
  // Health premium term (build v208): OPTIONAL so payloads
  // from before this build keep validating — absent prices
  // the year exactly as before (no premium reported, cash
  // left after health premiums = cash left after tax). The
  // year's GROSS marketplace premium of the enrolled plan
  // and the Medicare BASE premium per person on Medicare,
  // in dollars; negative amounts fail validation like every
  // other money dial here.
  healthPremiumAcaAnnual: z.number().finite().min(0).nullable().optional(),
  healthPremiumMedicarePerPerson: z.number().finite().min(0).nullable().optional(),
  // IRMAA surcharge payable THIS year (internal review
  // round 3 SHOULD-2): OPTIONAL so payloads from before
  // this build keep validating — absent prices the year
  // exactly as before (no payable IRMAA charged). The
  // surcharge actually payable in the priced year, in
  // dollars for the whole household — the figure on the
  // household's Medicare premium notice, or the plan
  // march's own IRMAA for that year; negative amounts fail
  // validation like every other money dial here. The pricer
  // charges it beside the base premium in the cash left
  // after health premiums — never in netTaxBill — and the
  // forward irmaa readout (the surcharge this year's MAGI
  // will cause in premiumYear) is a different figure,
  // never to be confused with this one.
  irmaaPayableAnnual: z.number().finite().min(0).nullable().optional(),
  // December-only pricing facts (S-2, engines review
  // round 2): OPTIONAL so payloads from before this build
  // keep validating — absent prices the year exactly as
  // before. The entering capital-loss carryforward (the
  // short-term and long-term banked losses and each one's
  // Washington-attributable portion, dollars, stated as
  // positive amounts) nets against the year's gains
  // through the shared loss ledger; rmdAlreadyReceived
  // (the part of the year's computed RMD already received
  // and already counted in the entered income) is netted
  // from the RMD the pricer adds, floored at $0, so a paid
  // RMD is never counted twice; dependentMagiForAca (a
  // filing dependent's MAGI) is added to the ACA household
  // MAGI only — never to AGI, taxable income, or tax.
  // Negative amounts fail validation like every other
  // money dial here.
  capitalLossCarryInSt: z.number().finite().min(0).optional(),
  capitalLossCarryInLt: z.number().finite().min(0).optional(),
  capitalLossCarryInStWa: z.number().finite().min(0).optional(),
  capitalLossCarryInLtWa: z.number().finite().min(0).optional(),
  rmdAlreadyReceived: z.number().finite().min(0).nullable().optional(),
  dependentMagiForAca: z.number().finite().min(0).nullable().optional(),
  // Reinvested yield (S-3, engines review round 2):
  // OPTIONAL so payloads from before this build keep
  // validating — absent prices the year exactly as before.
  // When true, the year's interest and ordinary dividends
  // are the plan march's reinvested yield (the
  // saved-plan-year loader's construction): they price as
  // income in full, but cashIn excludes them — the march
  // reinvested the yield and counted $0 of funding for it,
  // so counting it as spendable cash on top of the
  // march-sized sales and draws spent the same yield twice.
  yieldReinvested: z.boolean().optional(),
  // Inflation (S-4, engines review round 2): OPTIONAL so
  // payloads from before this build keep validating —
  // absent prices the year exactly as before. The annual
  // inflation rate, in percent, at which the year's
  // statute-fixed amounts are deflated — the plan march's
  // own treatment, so a future year agrees with the march
  // on taxable Social Security, tax, and NIIT. A rate at
  // or below −100% is outside the deflation factor's
  // domain and fails validation.
  inflationPct: z.number().finite().gt(-100).nullable().optional(),
  // Cash and Roth funding draws (S-6, engines review
  // round 2): OPTIONAL so payloads from before this build
  // keep validating — absent prices the year exactly as
  // before. Money taken out of the cash sleeve (cashDraw)
  // and out of the Roth accounts (rothDraw) to fund the
  // year's spending: spendable funding priced as its own
  // source — the draws count in cashIn and enter no tax
  // figure (not ordinary income, not a taxable sale, no
  // gain). Negative amounts fail validation like every
  // other money dial here.
  cashDraw: z.number().finite().min(0).optional(),
  rothDraw: z.number().finite().min(0).optional(),
  // Pre-tax spending draw (R3-M1, engines review round 3):
  // OPTIONAL so payloads from before this build keep
  // validating — absent prices the year exactly as before.
  // A pre-tax DRAW taken for spending: priced through the
  // same money-out stack as the conversion (ordinary
  // income in full), but unlike a conversion it IS
  // spendable cash, so it counts in cashIn. Before this
  // build the request accepted no such field, so the
  // action could not price a draw year the way the
  // December console prices one. Negative amounts fail
  // validation like every other money dial here.
  spendingDraw: z.number().finite().min(0).optional(),
  // Gain-harvest facts (P-S3, parity audit): OPTIONAL so
  // payloads from before this build keep validating —
  // absent prices the year exactly as before. The taxable
  // pool available to sell (dollars) and its blended
  // basis (percent): when BOTH are present the pricer
  // sizes the year's gain harvest inside the pricing,
  // exactly as it sizes the December console's (the
  // console has supplied the pair since build v113; the
  // request accepted neither before this build, so the
  // schema silently stripped them and a harvest year
  // priced as its un-harvested self). Either absent or
  // null prices no harvest. A negative pool or a basis
  // percent outside 0–100 fails validation like every
  // other out-of-range figure here.
  harvestPoolAmount: z.number().finite().min(0).nullable().optional(),
  harvestPoolBasisPct: z.number().finite().min(0).max(100).nullable().optional(),
});
export type PlaygroundYearArgs = z.infer<typeof playgroundYearIn>;

/* Build the engine inputs from a validated runPlaygroundYear
   payload. The only transformations left are the filing-status
   spouse coercions (for a non-MFJ return the spouse fields are
   inert: age null, Social Security $0, not on Medicare) — those
   are status semantics, not clamps. The schema has already
   rejected every negative amount, so nothing is normalized
   here; the values pass through exactly as validated.
   Dividend dials are the Form 1040's own lines, typed exactly
   as printed: ordinaryDividends is line 3b (the TOTAL, which
   includes the qualified part) and qualifiedDividends is
   line 3a (a subset of 3b, not an amount on top of it); the
   pricer (pricePlaygroundYear) splits the total so dividends
   are counted once — nonQualifiedDividends = max(0,
   ordinaryDividends − qualifiedDividends), the derivation
   the playgroundYearSemantics convention describeApi
   publishes (see PLAYGROUND_YEAR_SEMANTICS below). */
export function playgroundInputsFromArgs(
  args: PlaygroundYearArgs,
): PlaygroundYearInputs {
  return {
    taxYear: args.taxYear,
    filingStatus: args.filingStatus,
    agePrimary: args.agePrimary,
    ageSpouse: args.filingStatus === "mfj" ? args.ageSpouse : null,
    onMedicarePrimary: args.onMedicarePrimary,
    onMedicareSpouse: args.filingStatus === "mfj" ? args.onMedicareSpouse : false,
    interest: args.interest,
    ordinaryDividends: args.ordinaryDividends,
    otherOrdinary: args.otherOrdinary,
    taxExemptInterest: args.taxExemptInterest,
    ssPrimary: args.ssPrimary,
    ssSpouse: args.filingStatus === "mfj" ? args.ssSpouse : 0,
    conversion: args.conversion,
    stockSold: args.stockSold,
    stockBasis: args.stockBasis,
    qualifiedDividends: args.qualifiedDividends,
    pretaxBalance: args.pretaxBalance,
    // The spouse's balance and the reciprocal beneficiary
    // fact (N-1): carried verbatim; absent = no spouse
    // balance entered and the reciprocal fact not
    // established, exactly as before this build.
    pretaxBalanceSpouse: args.pretaxBalanceSpouse,
    primarySoleBeneficiaryOfSpouse: args.primarySoleBeneficiaryOfSpouse,
    spouseSoleBeneficiary: args.spouseSoleBeneficiary,
    acaHouseholdSize: args.acaHouseholdSize,
    acaBenchmarkAnnual: args.acaBenchmarkAnnual,
    stateRatePct: args.stateRatePct,
    residenceState: args.residenceState ?? null,
    itemizedMortgageInterest: args.itemizedMortgageInterest,
    itemizedSaltPaid: args.itemizedSaltPaid,
    itemizedCharitable: args.itemizedCharitable,
    itemizedOther: args.itemizedOther,
    // Education students (T6): carried verbatim; absent =
    // no students, so the year prices exactly as before.
    educationStudents: args.educationStudents ?? null,
    // Annual spending (build v126): cents to dollars;
    // absent / null = no spending given, no comparison.
    annualSpending:
      args.annualSpendingCents != null ? args.annualSpendingCents / 100 : null,
    // ACA reconciliation facts (build v193): carried
    // verbatim; absent aptcTaken = no reconciliation
    // priced, exactly as before this build.
    aptcTaken: args.aptcTaken,
    acaEnrollmentPremiumAnnual: args.acaEnrollmentPremiumAnnual,
    acaCoverageReduction: args.acaCoverageReduction,
    // Health premium term (build v208): carried verbatim;
    // absent = no premium priced, exactly as before.
    healthPremiumAcaAnnual: args.healthPremiumAcaAnnual ?? null,
    healthPremiumMedicarePerPerson: args.healthPremiumMedicarePerPerson ?? null,
    irmaaPayableAnnual: args.irmaaPayableAnnual ?? null,
    // December-only pricing facts (S-2): carried verbatim;
    // absent = no carry-in netted, no RMD netted, no
    // dependent MAGI added, exactly as before.
    capitalLossCarryInSt: args.capitalLossCarryInSt,
    capitalLossCarryInLt: args.capitalLossCarryInLt,
    capitalLossCarryInStWa: args.capitalLossCarryInStWa,
    capitalLossCarryInLtWa: args.capitalLossCarryInLtWa,
    rmdAlreadyReceived: args.rmdAlreadyReceived,
    dependentMagiForAca: args.dependentMagiForAca,
    // Reinvested yield (S-3): carried verbatim; absent =
    // the yield counts as cash in, exactly as before.
    yieldReinvested: args.yieldReinvested,
    // Inflation (S-4): carried verbatim; absent / null =
    // statute-fixed amounts undeflated, exactly as before.
    inflationPct: args.inflationPct,
    // Cash and Roth funding draws (S-6): carried verbatim;
    // absent = no cash or Roth funding counted, exactly as
    // before.
    cashDraw: args.cashDraw,
    rothDraw: args.rothDraw,
    // Pre-tax spending draw (R3-M1): carried verbatim;
    // absent = no draw taken, the year's money out all on
    // the conversion dial, exactly as before.
    spendingDraw: args.spendingDraw,
    // Gain-harvest facts (P-S3): carried verbatim;
    // absent / null on either = no harvest sized, exactly
    // as before.
    harvestPoolAmount: args.harvestPoolAmount,
    harvestPoolBasisPct: args.harvestPoolBasisPct,
  };
}

/* ---------------- Expected-return write field ----------------
   Round-5 fix 3: the expectedReturnPct field of both saved
   records (the Retirement record's retirementInputFields and
   the Roth record's rothInputFields in actions.ts), defined
   ONCE here so the fixtures pin the EXACT published schema.
   The bound: a return below −100% is refused at the save
   boundary — a balance cannot lose more than everything, and
   the engine's growth factor is floored at 0 besides, so a
   stored value under −100 could only ever price as a
   wipeout while claiming otherwise. −100 itself is valid:
   it prices a total wipeout, balances to $0. Null stays the
   blank (the caller's default applies), as on both records
   today. */
export const expectedReturnPctField = z.number().min(-100).nullable();

/* ---------------- Defaulted enum/kind write fields ----------------
   API follow-on 3, finding F17: the enum/kind fields on write
   inputs that carry a default. Each field schema is defined ONCE
   here and imported verbatim by actions.ts, so the fixtures pin
   the EXACT published field schema. The contract for every one
   of them: an ABSENT field takes the documented default (the
   live client relies on omission in places), and an unknown
   value — a typo like propertyKind "liabilty" — is REJECTED by
   the enum, never silently converted into the default. (Zod's
   .default only fills an absent value; it does not rescue an
   invalid one — the fixtures prove that against these objects.)
   The exhaustive sweep behind this list: every write action's
   request schema was checked for enum/kind fields carrying
   .default(...) or .optional().default(...); the only ones are
   the yearly-expense frequency (add + update) and the Net Worth
   account propertyKind (add) below. Every other enum/kind field
   in the registry (sourceType, txnKind, the split-bucket enum,
   drawOrder, solverEngine, spending unit, setYearlyExpenseVersion's
   frequency) is required or plain-optional and already rejects
   unknown values by construction. */

// The smoothed-bill frequencies, in the order describeApi and
// the client present them.
export const YEARLY_FREQUENCIES = [
  "yearly",
  "bimonthly",
  "quarterly",
  "semiannual",
] as const;
export const yearlyFrequency = z.enum(YEARLY_FREQUENCIES);
// addYearlyExpense / updateYearlyExpense: absent = "yearly".
export const yearlyFrequencyWithDefault = yearlyFrequency.default("yearly");

// Net Worth account property kinds (the values live in nwCore).
export const nwPropertyKind = z.enum(NW_PROPERTY_KINDS);
// addNwAccount: absent = "none" (an ordinary account).
export const nwPropertyKindWithDefault = nwPropertyKind
  .optional()
  .default("none");

/* ---------------- updateMonthlyBill request ----------------
   API follow-on 3, finding F18: the update request carries NO
   defaults for the optional fields. notes / category /
   keepLightsOn are optional-and-defaultless: absent means
   "preserve the stored value" (the handler writes only the
   fields actually sent, via monthlyBillUpdateSet in
   spendingCore), while an explicitly sent notes: null still
   clears the notes — the live bill form sends null for blank
   notes and always sends all five fields, so it behaves exactly
   as before. addMonthlyBill keeps its own defaults; this schema
   is the update's alone. */
export const updateMonthlyBillIn = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1).max(120),
  paidBy: z.string().min(1).max(60),
  notes: z.string().max(300).nullable().optional(),
  category: z.string().min(1).max(60).optional(),
  keepLightsOn: z.boolean().optional(),
  // Build v65 (CAS sweep, F18): the bill's five form fields as
  // the editor loaded them. The live form sends all five fields on
  // every save, so the handler refuses when any field it would
  // replace differs from its loaded base in storage. Optional:
  // omitting it keeps the legacy unchecked behaviour (named in
  // DATA-PLAN).
  // Build v121 (round-18 F3): `baseEpoch` is the restore epoch
  // the editor observed when it loaded (getDashboard's
  // restoreEpoch). When supplied, the write is refused when a
  // backup restore advanced the stored epoch since the load, even
  // when the stored fields still equal the base. Optional:
  // omitting it keeps the pre-v121 value-only check.
  baseEpoch: z.number().int().nonnegative().optional(),
  base: z
    .object({
      name: z.string().min(1).max(120),
      paidBy: z.string().min(1).max(60),
      notes: z.string().max(300).nullable(),
      category: z.string().min(1).max(60),
      keepLightsOn: z.boolean(),
    })
    .optional(),
});
export type UpdateMonthlyBillArgs = z.infer<typeof updateMonthlyBillIn>;

/* Attach the priced spend-from-cash sleeve to a parsed
   effective-inputs echo (API follow-on 2, finding F16; R4-3,
   finding F7): the echo carries the engine's effective
   starting sleeve the run actually priced with. Callers pass
   that value derived by deriveSpendFromCashSleeveStartDollars
   (taxEngine) from the same resolved inputs the run priced
   with, so the echoed value is the priced sleeve in every
   mode — tiers-derived, pool-capped, or $0 when
   spendFromCashPct is blank / 0 — as integer cents, or null
   only when no derivation was possible. The sleeve is a
   transient, never a saved field, so this shaping lives only
   on compute echoes. */
export function withSleeveEcho<T extends object>(
  parsed: T,
  sleeveCents: number | null | undefined,
): T & { spendFromCashSleeveCents: number | null } {
  return { ...parsed, spendFromCashSleeveCents: sleeveCents ?? null };
}

/* Threaded-pricing echo (re-audit SHOULD S-7): the fields the
   M-1 blank-yield fallback (contract v136) and the qualified-
   dividend share (contract v138) thread through pricing were
   previously invisible in every response and could not be
   passed by any caller. This shaping — the withSleeveEcho
   pattern applied to those transients — attaches them to a
   compute action's effectiveInputs echo, read DIRECTLY off
   the two objects the run itself priced from: the threaded
   transients off the resolved payload / merged scenario
   shape (yieldFallbackDividendPct / yieldFallbackInterestPct
   / qualifiedDividendSharePct — the derived percentages
   resolveArgsBalances threaded, or the caller's own supplied
   transients where the compute request accepted them), and
   the effective yields off the engine inputs built from that
   same shape (taxableDividendYieldPct /
   taxableInterestYieldPct / taxableDividendQualifiedPct on
   RothPlanInputs — the values planInputsFromSaved resolved:
   an entered yield as entered, a blank yield as its threaded
   fallback, the qualified share as threaded; null on the
   qualified field means the engine priced its 100%-qualified
   default). Nothing here derives or recomputes a percentage:
   the echoed values are the threaded / resolved values
   themselves, so the echo can never disagree with the pricing
   it describes. The transients are never saved fields: they
   appear only on compute echoes, never on getRothPlanner's
   saved block or any writer response. */
export type ThreadedPricingEcho = {
  yieldFallbackDividendPct: number | null;
  yieldFallbackInterestPct: number | null;
  qualifiedDividendSharePct: number | null;
  effectiveDividendYieldPct: number | null;
  effectiveInterestYieldPct: number | null;
  effectiveQualifiedDividendPct: number | null;
};
export function withThreadedEcho<T extends object>(
  parsed: T,
  threaded: {
    yieldFallbackDividendPct?: number | null;
    yieldFallbackInterestPct?: number | null;
    qualifiedDividendSharePct?: number | null;
  } | null | undefined,
  engineInputs: {
    taxableDividendYieldPct?: number | null;
    taxableInterestYieldPct?: number | null;
    taxableDividendQualifiedPct?: number | null;
  } | null | undefined,
): T & ThreadedPricingEcho {
  return {
    ...parsed,
    yieldFallbackDividendPct: threaded?.yieldFallbackDividendPct ?? null,
    yieldFallbackInterestPct: threaded?.yieldFallbackInterestPct ?? null,
    qualifiedDividendSharePct: threaded?.qualifiedDividendSharePct ?? null,
    effectiveDividendYieldPct: engineInputs?.taxableDividendYieldPct ?? null,
    effectiveInterestYieldPct: engineInputs?.taxableInterestYieldPct ?? null,
    effectiveQualifiedDividendPct:
      engineInputs?.taxableDividendQualifiedPct ?? null,
  };
}

/* ---------------- Hardening package (findings refresh 2026-10-19) ----------------
   The convention strings and shapings the hardening package
   publishes. Each follows the established pattern: the
   behaviour described is the shipped behaviour — these
   constants only make the contract state it — and the
   accuracy fixtures pin their required phrases so the text
   cannot silently drift. */

/* A-4: the score identities, in the field names the pricing
   responses carry. Verified against netCostBreakdown
   (rothOptimizer): netCost = tax + penalty + irmaa −
   acaCredit + terminal, the terminal split at the preserve
   floor (preserveExitRatePct inside it, heirRatePct on the
   excess), and endingAfterTaxWealth = the four ending
   balances minus terminal (the engine's own construction in
   taxEngine). NEGATIVE specimen: a synthetic fixture plan
   (MFJ, born 1975/1985, retire 57, $200,000 pre-tax / $800,000
   Roth / $1,000,000 taxable at a 100% basis, $60,000/yr
   spending, household of 5 stepping down to 2, family
   benchmark $32,000) priced through runRothCompare returned
   netCostCents -21041257. */
export const SCORE_IDENTITIES =
  "Score identities, in the field names the pricing responses carry: netCostCents = totalTaxCents + irmaaCents + penaltyCents + terminalCents − acaCreditCents − educationRefundableCents, plus — only when the plan enters the health premium term (build v208; see the healthPremiumSemantics convention) — healthPremiumCents, the lifetime GROSS health premium, added beside the ACA credit subtracted above so the identity's net premium effect is the lifetime net premium; a plan that does not enter the term carries healthPremiumCents of 0 and the identity is exactly as stated, where totalTaxCents is lifetime federal plus state tax, educationRefundableCents is the lifetime refundable education credit (the refundable AOTC portion, §25A(i)) credited beside the ACA premium credit, and terminalCents is the exit tax on the ending pre-tax balance — the preserved portion (up to preservePretaxCents) priced at preserveExitRatePct, any excess at heirRatePct. AMT is inside federalTax and never added on top: each year's federalTax is its regular income tax after nonrefundable credits plus its NIIT plus any AMT owed, so the AMT sits inside totalTax (and totalTaxCents) already and the lifetime and scenario AMT figures name that component only. The NIIT likewise sits inside federalTax — it is a component of the year's federalTax and therefore of totalTax, never a separate add-on beside them. For a plan with salary years (priced through runWorkYearsCompare, whose money is in dollars), the same identity holds on the all-in figures: allInTax = totalTax + penalty + irmaa − acaCredit − educationRefundable + terminal, where totalTax folds in the work years' own federal tax, state tax, and employee payroll tax — payroll tax is its own component of totalTax (the payrollTax field on the compare rows and in the work-years ledger, with its Social Security, Medicare, and Additional Medicare parts), priced from each salary year's own law table (that year's wage base, rates, and Additional Medicare threshold); the employer share of payroll tax is not priced. A plan with no salary years carries payrollTax of $0 and prices exactly as before. The score can be NEGATIVE: when a plan's lifetime ACA premium credits exceed its lifetime taxes, the plan net-saves — an observed runRothCompare run on a synthetic fixture plan returned netCostCents of -21041257, a net gain, not an error. endingAfterTaxWealthCents = endingPretaxCents + endingRothCents + endingTaxableCents + endingHsaCents − terminalCents − unpaidTaxCents, where unpaidTaxCents is the lifetime assessed tax the balances could not pay ($0 on any solvent plan — without the term an insolvent plan's wealth was overstated by exactly the unpaid amount; see the unpaidTaxSemantics convention) (the engine computes wealth from unrounded dollars and rounds once, so recomputing it from the published cents can differ by a cent).";

/* A-13: what lawYear means across a multi-decade plan, as
   rewritten by the T1 build (per-calendar-year law tables):
   the engine prices each plan year under that year's own
   table, carrying the newest table forward past the end of
   the published table, and the statutorily unindexed
   thresholds deflate from the table's own year — the rule a
   cold reader needs to price a future year by hand. */
/* T3: the state-tax semantics. The behaviour this text
   describes is the shipped behaviour (priceYear's state
   branch and waCapitalGainsTax in taxEngine.ts): state tax
   stays its own component of every year's tax and of the
   score identity either way — only what prices it changes
   with the residence field. */
export const STATE_SEMANTICS =
  "State tax: the plan's state of residence (residenceState on the Roth inputs; the Playground prices it per year) decides how the stateTax component is priced, and stateTax remains its own component of each year's tax and of the score identity either way. With no residence chosen (absent / null) or residenceState 'other', the state tax is the flat stateRatePct applied to the year's federal taxable income, exactly as before this build. With residenceState 'WA', Washington's capital-gains excise (RCW 82.87) prices the state tax INSTEAD of the flat rate — the two never stack, and the flat rate is ignored for a Washington year. The excise applies only to the year's Washington-allocated long-term capital gains: in this engine, the realized long-term gains from taxable-account sales (a plan year's detail.ltcg; a Playground year's stock gain). Qualified dividends are not capital gains and never enter the base; retirement-account distributions (RMDs, conversions, pre-tax draws) and Social Security never enter it either — assets held in retirement accounts are exempt under RCW 82.87.050. The year's own law table carries the excise parameters: a 7% rate on taxable Washington capital gains, plus 2.9% on the portion of taxable Washington capital gains above $1,000,000 (the surtax threshold is statute-fixed — RCW 82.87.040(1)(b) states it and it is not among the amounts RCW 82.87.150 adjusts annually — so, like the statute-fixed federal thresholds named in lawYearSemantics, the Washington $1,000,000 surtax threshold deflates in today's-dollars projections at the plan's inflation rate for each year the priced year runs past its law table, and is exactly $1,000,000 in the table's own year), after the year's standard deduction ($278,000 in the 2025 and 2026 tables — the 2026 table carries the 2025 amount forward because the Department of Revenue had not published a 2026 amount when the table was sourced) and after the charitable donation deduction of RCW 82.87.080 (donations to qualified organizations above the year's threshold, capped; the donations figure is the household's ONE charitable input — the same figure that is the charitable component of the federal itemized deductions (see the itemizedDeductionSemantics convention) — so the deduction prices in plan years and Playground years alike whenever that input is entered, and is $0 when it is not). The standard deduction and the charitable threshold and cap are the opposite case from the surtax threshold: they are adjusted annually by the Department of Revenue under RCW 82.87.150, so the Washington standard deduction and charitable amounts are DOR-indexed and stay at their published nominal values in every priced year. A year whose gains are at or below the standard deduction prices $0 of state tax; a net capital loss year prices $0, and a negative Washington amount itself carries nothing forward (RCW 82.87.040(3)) — but that same subsection includes a federal loss carryforward in adjusted capital gain to the extent it is included in the federal net long-term capital gain computation and is directly attributable to losses from sales or exchanges allocated to this state under RCW 82.87.100, so in plan and work years the excise base is the year's gross realized long-term gains minus the Washington-attributable carryforward the year's gains absorbed (see the loss-carryforward semantics for the attribution inputs and rules). Plan-year rows surface the priced excise's components as waGains, waStandardDeduction, and waTaxableGains; the Playground result carries waGains, waStandardDeduction, and waTaxableGains likewise. Washington is the only state with a rules layer; every other state prices through the flat rate. FLAT-RATE ESTIMATE (Engine Review 3, E3-S2): a flat-rate state tax is an ESTIMATE only — the caller-supplied stateRatePct applied to federal taxable income — and every priced year names it as such in its stateTaxProvenance (kind 'flat-rate-estimate'). Other states may differ in taxable-income definitions, deductions, credits, retirement-income exclusions, and marginal rates, so a flat-rate result must never be presented as an exact state tax return. No rate is ever auto-assigned: a caller that supplies no rate prices 0% (no state tax), never a default state's rate; the only supplied defaults in the codebase are 0 — every non-test default is `?? 0` (the saved-record read and the adapter's normalize). The 5% rates in the test files are caller-supplied fixture rates (three in review3Tax.test.ts, plus pre-existing ones in taxFixtures.ts and decemberCore.ts's test block), never defaults. A Washington year prices the excise instead of the flat rate and ignores the rate entirely — the Washington excise and the flat rate never stack. WA AMOUNTS RE-CHECK (November 2026): the 2026 row still carries the 2025 DOR amounts ($278,000 standard deduction / charitable threshold, $111,000 charitable cap) because DOR's own pages, as crawled November 2, 2026, still publish only the 2025 amounts; one secondary source claims a November 12, 2026 DOR check publishing 2026 amounts of $290,000 / $116,000, but that claim is not validated against a DOR source, so the row is unchanged and the claim stands as an open verification item.";

/* T4: the capital-loss carryforward semantics. The
   behaviour this text describes is the shipped behaviour
   (applyLossLedger + the ledger wiring in simulateRothPlan,
   taxEngine.ts): the ledger is a plan-level mechanism — the
   single-year Playground is untouched by it and keeps its
   in-year §1211(b) pricing. */
export const LOSS_CARRYFORWARD_SEMANTICS =
  "Capital-loss carryforward: plan pricing carries a capital-loss carryforward ledger across the plan's years (IRC §§1211(b) / 1212). A year's net capital loss first offsets that year's capital gains, then up to $3,000 of it ($1,500 if married filing separately, a filing status this engine does not price) offsets ordinary income for the year, and the remainder carries into the next year with its character preserved. The allowance is claimed on the year's return in full — the year's AGI and tax price exactly as if every allowance dollar were used — but the carryforward is consumed only by the part of the allowance that actually offset the year's taxable income (the Capital Loss Carryover Worksheet's utilization limit: the allowance capped at the year's taxable income computed without the allowance, reconciled against the year's final priced taxable income). The unused part is not consumed and carries into the next year with the rest, the used part still taken short-term first: a year with no taxable income for the allowance to offset consumes none of it, however many such years run in a row, and a year that absorbs only part of the allowance consumes exactly that part. Short-term and long-term losses are tracked separately and consumed in the statutory (Capital Loss Carryover Worksheet) order: a long-term carryover nets inside the long-term column first, a short-term carryover then nets against a surviving net long-term gain, and the year's $3,000 allowance is taken from the short-term remainder before the long-term remainder. The plan inputs capitalLossCarryInStCents / capitalLossCarryInLtCents state the household's banked losses entering the plan's first year (integer cents, losses stated as positive amounts; blank / absent = $0 = no banked loss, and the plan prices exactly as before this build). Later years' gains absorb the carryforward like any gains — including gains a strategy's gain harvest realizes — and in a year whose net capital result is still a loss the priced allowance also reduces the year's §1411 NIIT base, the same allowable-loss rule the single-year pricer already applies. Qualified dividends are never netted against a loss or a carryforward; they price whole in every year. A carryforward is a tax attribute, not a balance: it never touches an account balance, the taxable pool's basis, or ending wealth, and an unused balance at the plan's end simply expires. Washington's capital-gains excise (contract v101, round-14 fix F4): RCW 82.87.040(3) bars carrying a negative Washington amount forward, but it also provides that, to the extent a loss carryforward is included in the calculation of the individual's federal net long-term capital gain and that carryforward is directly attributable to losses from sales or exchanges allocated to this state under RCW 82.87.100, the carryforward is included in the calculation of the individual's adjusted capital gain — and RCW 82.87.020(1) adds back only the carryovers from non-Washington sales (1)(c), exempt sales (1)(d), and pre-2022 sales (1)(e), never a Washington-allocated one. The plan inputs capitalLossCarryInStWaCents / capitalLossCarryInLtWaCents therefore state, for each character, the Washington-attributable portion of the entering carryforward (integer cents, losses stated as positive amounts, each a portion of — and clamped to — that character's total; blank / absent = $0 = no Washington attribution, and the excise prices on the year's gross realized gains exactly as before this build). A priced year's Washington base is the year's gross realized long-term gains minus the Washington-attributable carryforward that year's gains actually absorbed: only the absorbed part is included in the federal net long-term capital gain computation, so an attributable dollar that instead rides the $3,000 allowance against ordinary income, or carries out unused, does not reduce the base, and the non-Washington remainder never reduces it. Within a character the pool is fungible and consumption is attributed pro-rata — the Washington share of a character's gains-absorption, and of its used allowance, is that character's Washington share of the amount consumed — and the Washington-attributable remainder carries forward alongside its character, in plan years and work years alike, until gains absorb it or the used allowance consumes it. Plan-year rows surface the absorbed Washington part as lossWaAbsorbed, and — since follow-up #4 (contract v153) — the year's detail also surfaces the Washington-attributable parts entering and leaving, by character (lossCarryInWaSt / lossCarryInWaLt and lossCarryOutWaSt / lossCarryOutWaLt on RothYearDetail), the portions of the entering and leaving totals above that are attributed to Washington-allocated sales. Plan-year rows surface the ledger per year (lossCarryInSt / lossCarryInLt entering, lossAbsorbed consumed against the year's gains, lossAllowance priced, lossCarryOutSt / lossCarryOutLt leaving; the funding rows carry the same figures in integer cents). Work years price through the same ledger (contract v100): the work-years roll threads the banked loss through each salary year — a work year realizes gains only on a deficit-funding Taxable sale, nets those gains against the carry-in through the same transform, claims the year's allowance against its taxable income even in a year with no sale, and reconciles each year's carry-out once, at year end, against that year's final priced taxable income — and the rolled plan handed to the retirement march enters with the CONSUMED carryforward (the carry-out after the last work year), never the entering balance priced a second time — the Washington-attributable portions thread through the work years and hand over consumed the same way (contract v101), so a salary year's Washington base deducts only the Washington-attributable absorbed part, exactly as a retirement year's does; a standalone work-year price enters from the plan's stated carryforward. The single-year pricer runs the same ledger when a carry-in is supplied: the December console supplies one since contract v111, the Playground's own dials supply one since S-2 (contract v148), and since follow-up #4 (contract v153) the Playground's saved-plan-year loader fills those dials from the march year's detail — the federal pair from lossCarryInSt / lossCarryInLt and each character's Washington-attributable portion from lossCarryInWaSt / lossCarryInWaLt — so a loaded year prices the march row exactly, Washington excise included; a Playground year with no carry-in supplied and no net capital loss of its own prices its typed year in-year only, exactly as before. Since R1 (parity re-review, contract v162) the single-year pricer also runs the ledger when the typed year itself realizes a net capital loss, even with no carry-in supplied: the year's pricing is unchanged (with a zero carry-in the ledger's transform is the in-year computation term for term), but the year now REPORTS the carry-out its own loss generates — the loss less the part of the §1211(b) allowance the year's taxable income actually used, reconciled once against the year's final priced taxable income before the allowance, exactly as an entered carry-in reconciles — so the Playground projection's year-to-year chain (and the December console's carry-out readouts, which read the same priced fields) carry a newly realized loss forward instead of dropping it.";

/* T5: the itemized-vs-standard deduction semantics. The
   behaviour this text describes is the shipped behaviour
   (priceYear's deduction step in taxEngine.ts): the
   greater-of rule in one place, shared by every pricing
   surface, with the SALT cap carried as dated law-row data
   (taxLaw.ts) rather than engine constants. */
export const ITEMIZED_DEDUCTION_SEMANTICS =
  "Itemized deductions: a plan may enter four itemized components — itemizedMortgageInterestCents (mortgage interest), itemizedSaltPaidCents (state and local taxes paid), itemizedCharitableCents (charitable contributions), and itemizedOtherCents (other itemized deductions), all integer cents; the Playground prices the same four components per year in dollars. Every component is optional: blank / absent = $0, and with no components entered the itemized total is $0 and every year prices exactly as before this build. Each priced year takes the GREATER of (a) its standard deduction — the year's law-table amount for the filing status plus the age-65+ additional amounts for each person aged 65+ on the return (the add-ons belong to the standard side only) — and (b) the itemized total, the sum of the four components with the state-and-local-taxes component first capped at that year's SALT cap. The SALT cap is dated law-table data (IRC §164(b)(7), as amended by §70120 of Public Law 119-21), consulted by the pricer BY CALENDAR YEAR from the enacted schedule — never a single hard-coded figure across years, and never the newest law row's figure carried forward. The schedule is enacted law, stated in full: the applicable limitation is $40,000 for 2025, $40,400 for 2026, $40,804 for 2027, $41,212.04 for 2028, and $41,624.16 for 2029 (the statute applies 101% of the prior year's amount successively, producing those cents), and for taxable years beginning after 2029 the limitation is $10,000, flat and permanently — no year after 2029 ever falls back to a higher cap. The limitation is the same for every filing status this engine prices; married filing separately takes half (a status this engine does not price). The cap phases down for high incomes exactly as the statute writes it, before 2030 only: reduced by 30% of the year's modified AGI above that year's phase-down threshold — $500,000 for 2025, $505,000 for 2026, $510,050 for 2027, $515,150.50 for 2028, and $520,302.01 for 2029 (the same successive 101% escalation) — never below the $10,000 floor; from 2030 the limitation is $10,000 with no phase-down, so it is $10,000 at any income. Modified AGI for this purpose is AGI (the statute adds back only foreign-income exclusions the engine does not model, and tax-exempt interest is not added back). The cap's dollar figures are statutory, not inflation-indexed, so under the engine's today's-dollars convention they deflate at the plan's inflation rate for each year the priced year runs past the schedule entry it prices under — in an entry's own year they apply exactly as enacted, and the post-2029 entry is dated 2030. The components stay separate at every layer — never one lump — so the SALT dollars remain identifiable (the cap applies to them alone, and the itemizedSaltAllowed figure on the year outputs is the SALT amount after the cap). The temporary senior deduction (2025–2028) is NOT part of either side of the comparison: it is added on top of whichever side wins, because §151(d)(5)(C) allows it whether or not the filer itemizes. The state and local taxes the engine itself prices (the T3 state layer) are never re-entered here — the SALT component is taxes PAID, as the household knows them. There is exactly ONE charitable input: itemizedCharitableCents is a component of the federal itemized total AND the donations figure the Washington charitable deduction (RCW 82.87.080) prices from — no second charitable figure exists. Plan-year rows and funding rows surface the year's itemizedDeduction (the capped itemized total; integer cents on the funding rows) and deductionTaken ('standard' or 'itemized' — 'standard' on a tie), and the Playground result carries itemizedDeduction, itemizedSaltAllowed, and deductionTaken likewise, so every priced year shows which deduction won and by how much. 2026 DEDUCTION TRIO (Public Law 119-21, tax years beginning after December 31, 2025 — law years 2026 and later ONLY; a year priced under the 2025 law row takes none of the three and prices exactly as before): (1) Charitable floor for itemizers (IRC §170(b)(1)(I)): the charitable component of the itemized total is the entered charitable input reduced by 0.5% of the contribution base — the year's AGI floored at $0 (a percentage limit on a negative base is $0; the engine models no net-operating-loss carryback) — with the result floored at $0. The floor applies to the engine's single aggregate charitable input; floor-disallowed amounts do NOT carry forward. The allowed amount is surfaced as itemizedCharitableAllowed on the year outputs (integer cents as itemizedCharitableAllowedCents on the funding rows). CHARITABLE PERCENTAGE CEILING (IRC §170(b)(1)(G); engine-audit round-2 Finding 4 fix — NOT part of the 2026 trio: the 60% cash limit is in effect for every law year this engine holds, so the ceiling applies in every priced year, including a year priced under the 2025 law row): the charitable component of the itemized total may not exceed 60% of the contribution base — the year's AGI floored at $0 (the engine models no net-operating-loss carryback). The engine's single aggregate charitable input carries no cash/property split and is treated throughout as cash contributions to public charities, so the 60% cash ceiling applies to the whole input. ORDERING: the §170(b)(1)(I) floor is applied to the entered input FIRST and the 60% ceiling then caps the after-floor amount, so the final charitable component never exceeds 60% of the contribution base (on the audit's case — 2026 MFJ, AGI $100,000, $80,000 of cash giving — the floor leaves $79,500 and the ceiling caps the component at $60,000; the pre-fix engine allowed the full $79,500). The excess over the ceiling is NOT deducted in the year and does NOT carry forward: the engine keeps no §170(d)(1) five-year carryforward ledger (floor-disallowed amounts likewise do not carry), so the ceiling errs conservative — it can overstate a later year's tax, never understate the current year's. The §68 limitation still applies AFTER the ceiling, as after every other limitation. The ceiling applies ONLY to the itemized charitable component: the §170(p) non-itemizer deduction keeps its own per-status caps, and the Washington excise's charitable deduction keeps pricing from the raw charitable input exactly as before. (2) The §68 limitation, applied AFTER all other limitations (the SALT cap, the charitable floor and ceilings, and the mortgage rules; home mortgage interest is NOT exempt — the 2025 amendment removed the old carve-outs): the otherwise-allowable itemized total is reduced by 2/37 of the lesser of (a) the itemized total or (b) the amount by which (taxable income determined without regard to §68, increased by the itemized total) exceeds the dollar threshold where the 37% bracket begins for the filing status and law year — read from the year's law row (the top of its 35% bracket; $768,700 for married filing jointly in 2026). The reduction is surfaced as section68Reduction (section68ReductionCents on the funding rows), and the REDUCED itemized total is the itemizedDeduction that competes against the standard side. The AMT tentative computation keeps using the unreduced figures: in an itemized year AMTI is priced from the taxable income determined without regard to §68. (3) The non-itemizer charitable deduction (IRC §170(p)): when the standard side wins, the year's charitable input is ALSO deductible, capped at $2,000 married filing jointly / $1,000 single or head of household / $500 married filing separately (the $500 married-filing-separately figure is ASSUMED — the Code's usual halving of the single amount; this engine prices no married-filing-separately status, so the assumed figure never prices). SIMPLIFICATION: the engine's single charitable input carries no cash/property split, so the whole input is treated as cash contributions for §170(p). The 0.5% floor NEVER applies to the §170(p) deduction. PLACEMENT: §170(p) is a deduction FROM adjusted gross income in determining taxable income — §63(b)(4) lists it among the amounts subtracted from AGI for a taxpayer who does not itemize, and §62 (the adjustments in arriving at AGI) does not list it — so it is priced BELOW THE LINE: it does NOT reduce the year's agi, magi, or acaMagi, and on a standard-side year it is INSIDE the deductions figure (the standard deduction + the §170(p) amount + any §151(d)(5)(C) senior deduction), so taxable income still foots as AGI minus deductions (surfaced as nonItemizerCharitableDeduction, or nonItemizerCharitableDeductionCents on the funding rows). The standard-vs-itemized comparison accounts for §170(p) exactly as before: the standard side carries standard + §170(p) against the itemized total after the floor and §68. The §151(d)(5)(C) senior deduction's phase-out is priced on the year's AGI — the true AGI, on either side, because §170(p) never touches AGI; the §86 taxable-benefits amount is unaffected by §170(p) either way. (Placement corrected by the engine-audit round-2 fix: the deduction trio's original build priced §170(p) above the line as a flagged judgment call; the statute places it in §63(b), below the line.) The Washington excise's charitable deduction is unaffected: it prices from the raw charitable input exactly as before.";

/* Fixture-honesty repair (2026-10-23): the 1949 RMD-age
   simplification, stated in the contract as well as at the
   code site. The behaviour this text describes is the
   shipped behaviour (rmdAgeForBirthYear in taxLaw.ts, whose
   comment says the same thing) — this constant only makes
   the contract state it: the statute splits the 1949 birth
   cohort at July 1, and the engine's birth-year-only inputs
   cannot express that split. */
export const RMD_AGE_SEMANTICS =
  "RMD age by birth year (SECURE 2.0 §107): the engine's inputs are birth YEARS only (birthYearPrimary / birthYearSpouse), and the RMD age is read from the birth year — 1948 or earlier → 70½, 1949–1950 → 72, 1951–1959 → 73, 1960 or later → 75. DOCUMENTED SIMPLIFICATION — the 1949 cohort: the statute splits that one birth year at July 1 (26 CFR §1.401(a)(9)-2(b)(2)): a person born BEFORE July 1, 1949 has an RMD age of 70½, and a person born on or after July 1, 1949 has an RMD age of 72. A birth year alone cannot express that split, so the engine prices ALL of 1949 at 72 — a January–June 1949 birth is therefore priced with the July-onward cohort's age (72) instead of its statutory 70½. No other cohort is affected: every other birth year maps to a single statutory age, and the split matters only to a household whose pre-tax owner's birth date falls in January–June 1949.";

/* Round-3 fix (2026-10-26): the two beneficiary facts are
   separate facts with separate effects. Before this build
   the spouse's RMD table selection (December console /
   single-year pricer, round 2) read the one existing fact
   symmetrically, and the long-horizon march always priced
   the spouse's RMD on the Uniform table — both wrong for a
   household where the designations are not reciprocal or
   where the spouse is the older owner. */
export const RMD_BENEFICIARY_SEMANTICS =
  "RMD lifetime-table selection — TWO SEPARATE beneficiary facts (IRS Publication 590-B): an IRA owner's RMD divisor comes from the Joint and Last Survivor Life Expectancy Table (Table II) only when the owner's spouse is the account's sole beneficiary AND is more than 10 years younger than the owner; otherwise the Uniform Lifetime Table applies — and the test is applied PER OWNER, on that owner's own beneficiary designation. The inputs therefore carry one fact per direction, and neither fact is ever read for the other owner: spouseSoleBeneficiary states the spouse is the sole beneficiary of the PRIMARY's pre-tax accounts and selects ONLY the primary's RMD table; primarySoleBeneficiaryOfSpouse states the primary is the sole beneficiary of the SPOUSE's pre-tax accounts and selects ONLY the spouse's RMD table. On the Roth plan record primarySoleBeneficiaryOfSpouse is additive and nullable: absent / null / false = NOT established, and the spouse's RMD then prices on the Uniform Lifetime Table (the conservative direction — Uniform gives the larger RMD; assuming reciprocity when it does not hold would understate her RMD and overstate the ACA credit), so every record written before this field existed prices bit-identically. The same split applies in the December projection console's state and in the single-year pricer: in the December state primarySoleBeneficiaryOfSpouse is tri-state (boolean or null) — null = UNANSWERED, a stored blob predating the field parses a missing key as null (never as false), an unanswered console value is resolved at load from the Tax Plan record's value for the same fact when the record answers (an explicit console true or false is never overwritten, and that load-time resolution writes nothing to the stored blob), and only an explicit true selects the Joint table for the spouse's RMD — null and false both price Uniform. A survivor year's RMD on the combined inherited balance is unchanged: it prices on the survivor's clock on the Uniform table, which neither fact describes. DECEMBER STATE PROVENANCE (contract v53): every December save writes a state-format marker (decemberStateFormat 3) beside the state fields. A blob WITHOUT the marker is pre-marker format: a stored false for primarySoleBeneficiaryOfSpouse in it is a STORED ANSWER and stands — the record overlay never overrides it — but it parses with legacyBeneficiaryAnswerUnconfirmed set, the console asks the user to confirm it, and the flag clears only when the user changes that control; a false in a with-marker blob is likewise a genuine answer; a stored true in a pre-marker blob stays true (a deliberate act in every version), and a missing key or explicit null still reads as UNANSWERED (null). Load resolution is an OVERLAY for display and pricing only and never enters the saved state: while the console's own value is unanswered, the view displays the record-resolved value as inherited, but any save the console makes — including an autosave triggered by editing any other field, and the first-open preseed — persists the console's own unanswered (null) value for that field; the blob's value changes only when the user changes that control in the console. The same provenance discipline governs the per-owner pre-tax balances: a stored blob whose split keys hold no amount for either owner but which carries the legacy combined pretaxBalance has balance ownership UNANSWERED (the parsed state carries pretaxSplitExplicit false and null split fields, the combined amount preserved); at load, when the record supplies BOTH owner amounts with a positive sum, resolution allocates the SAVED combined total across the owners by the record split's proportions (each share rounded to cents, the residual to the larger rounded share, tie to the primary) for display and pricing and never changes the total; when the record supplies EXACTLY ONE owner amount, that owner receives min(known, saved total) and the other owner receives the remainder (saved total minus that), both as numbers, so the total is still preserved exactly — a totals mismatch over $0.01 between the record split's sum and the saved total surfaces a console note naming both totals, and the partial-cap case (exactly one amount known and that amount above the saved total by more than $0.01) likewise surfaces a note naming the record figure and the saved total; the combined-to-primary assignment survives only as the last-resort fallback when the record has no usable split (neither amount known, or a both-known record sum of $0), a blob with an explicit split always governs over the record, and a save persists the stored provenance (combined, unanswered) until the user edits either balance field in the console, from which point the console's own values govern. DECEMBER ACA RECONCILIATION (contract v54): each priced December case reconciles in all years against its EFFECTIVE final credit — the priced credit when there is one; $0 when the priced credit is null because nobody in the household can be on the marketplace on the console's Medicare facts (a known-zero credit: the allowable credit is $0 by construction); null only when the priced credit is null AND someone is marketplace-eligible but no benchmark premium was entered (genuinely unpriced). creditAtHeadline itself is unchanged — it remains the engine's priced credit, null in both null cases; only the reconciliation uses the effective value. creditStillDue is max(0, effective final credit − APTC taken) whenever the effective credit is known (null only when genuinely unpriced); excessAptcRepayment for 2026 and later is max(0, APTC taken − effective final credit) with no repayment caps, while before 2026 it is $0 when APTC taken is at or below the effective final credit and null when APTC taken exceeds it (repayment genuinely unmodeled — pre-2026 caps are not modeled), and null in every year when the credit is genuinely unpriced; netSettleAtHeadline is null only when the repayment is unmodeled or the credit is genuinely unpriced, and otherwise total tax − creditStillDue + excessAptcRepayment − the year's refundable education credit (contract v103 — credited beside the ACA credit exactly as the plan score identity credits it; $0 when no education expenses are entered, so a no-student year is bit-identical) — so a no-marketplace year produces a number (the total tax, plus any repayment) even though creditAtHeadline stays null — with a negative net labeled an estimated refund at filing; each null net carries a netSettleNote naming which null case applies (the unpriced-credit reason wins whenever the credit itself is unpriced, in any year), and netSettleNote is null whenever the net is a number. Legacy tax-character provenance: format-3 blobs carry the flags (legacyRocSplitUnconfirmed / legacyJanPaidSplitUnconfirmed) as stored — authoritative; pre-format-3 blobs derive them (a strayROC amount whose strayROCOrdinary key is absent or still at its default, or a strayJanPaid amount whose strayJanPaidQualifiedAmount key is absent or still $0); the flags change no pricing (the entered split values govern exactly as before), the December view shows a check-it note at the affected checklist items, runDecemberProjection's warnings name the unconfirmed character, and each flag clears ONLY when the user edits the matching control (the ROC ordinary split, the January-paid qualified amount) — an unrelated save no longer clears them.";

export const LAW_YEAR_SEMANTICS =
  "lawYear names the newest published law table the engine holds; lawYearsAvailable lists every table the engine holds. Each year of a plan prices under its own calendar year's table: a year with a published table prices under that table, and a year beyond the newest published table carries that newest table forward in today's dollars — its inflation-indexed figures (brackets, standard deduction, capital-gains thresholds, IRMAA tiers) stay at their table values in real terms — so a scheduled law change takes effect in a plan exactly when its dated table does, with no engine change. A year EARLIER than the oldest published table prices under that oldest table — the earliest law the engine holds — never under a later year's law (contract v145, re-audit round 3 SHOULD-10: before this version such a year silently priced under the newest table, so a 2023 or 2024 year was taxed with the newest table's brackets, standard deduction, and thresholds); wherever a priced year is surfaced with the law row it used (runPlaygroundYear's lawYearUsed), that row is named, so the substitution is on the record. Figures a statute does not inflation-index — the NIIT thresholds, the Social Security provisional-income thresholds (§86), the SALT cap figures (the cap, its phase-down start, and its floor), and the education-credit figures (the AOTC and Lifetime Learning expense caps, credit amounts, and the §25A phase-out range) — are stated in their table's dollars and deflate at the plan's inflation rate for each year the priced year runs past the table it prices under. The same deflation reaches every other statute-fixed amount at its pricing site (contract v61): the senior deduction (IRC §151(d)(5)(C)), the §170(p) non-itemizer charitable caps, the Additional Medicare threshold (IRC §3101(b)(2)) and the HSA age-55 catch-up (IRC §223(b)(3)) priced in work years, and Washington's $1,000,000 capital-gains surtax threshold (RCW 82.87.040(1)(b)); Washington's standard deduction and charitable amounts are Department-of-Revenue-indexed and do not deflate. ACA guideline convention: projected years price the ACA cliff on the newest poverty-guideline row in today's dollars, while the single-year pricer applies the statutory lookback to its named year. LAW PROVENANCE (Engine Review 3, E3-S1): every priced year carries its law provenance beside its figures — priceYear's lawProvenance, each plan year's detail.lawProvenance, each work year's lawYearUsed / lawStatus, the single-year result's lawProvenance, runPlaygroundYear's lawProvenance, and each December case's lawProvenance and stateTaxProvenance — naming the row actually used and its status: 'exact' (the year's own published row), 'carried-forward' (past the newest published row: a PROJECTION under today's law in today's dollars, never published law for that year, and no future legislation is assumed), or 'carried-backward' (before the oldest published row: the earliest row, never a later year's law). Dated schedules enacted outside the base law row keep pricing by their own calendar year inside a carried-forward year — the SALT schedule ($40,804 in 2027, $41,212.04 in 2028, $41,624.16 in 2029, $10,000 flat from 2030), the OBBBA senior deduction's 2025–2028 window, and the AMT phase-out reset — so provenance names the BASE row only. 2027: the federal figures are published (IRS Rev. Proc. 2026-35, IR-2026-133), but no 2027 law row is adopted — the CMS half (2027 Part B premium + IRMAA tiers) is not yet published, and the table updates only when both halves exist; until then a 2027 year prices on the 2026 row carried forward. SINGLE-YEAR DECISION: runPlaygroundYear prices an unsupported tax year under the fallback row with its provenance on the record (the December console and the Playground projection price 2027+ years this way by design); it does not reject the year. The AI adapter's single-year tool differs deliberately — it rejects an unpublished tax year outright.";

/* Build C: the ACA applicable-percentage semantics. The
   behaviour this text describes is the shipped behaviour
   (acaCreditFor in taxEngine.ts + acaTableFor in
   taxLaw.ts): one shared §36B step prices every surface,
   with the percentage tables carried as dated data in
   taxLaw.ts — including the 2027 partial row and the
   projected-mode scope limit that keeps it out of every
   projection. */
export const ACA_SEMANTICS =
  "ACA applicable percentages (IRC §36B): the share of household income a household is expected to contribute toward the benchmark (second-lowest-cost Silver) plan is read from the coverage year's applicable-percentage table by income as a percentage of the federal poverty line, linearly interpolated inside each band. BAND EDGES ARE LOWER-INCLUSIVE: the published tables define each band as at least X% but less than Y% of the poverty line (Rev. Proc. 2025-25, §3.01 for coverage year 2026; Rev. Proc. 2026-26 for coverage year 2027), so income exactly at a band's lower edge takes that band's INITIAL percentage, interpolating to its final percentage at the top edge — for example, income at exactly 133% of the poverty line prices the second band's initial percentage (3.14% for 2026 coverage; 3.23% for 2027 coverage), not the first band's percentage (2.10% for 2026; 2.15% for 2027), while income a hair below 133% prices the first band. This lower-inclusive selection applies uniformly to every band edge (133%, 150%, 200%, 250%, and 300%) and every table row; at the other edges the lower band's final percentage equals the next band's initial percentage, so only the 133% edge changes a priced figure. The 400% cliff semantics are unchanged: for 2026 and later coverage a credit pays at exactly 400% of the poverty line and is $0 above it. The 2027 table (Rev. Proc. 2026-26, Internal Revenue Bulletin 2026-31) is: under 133% → 2.15%; 133–150% → 3.23% to 4.30%; 150–200% → 4.30% to 6.78%; 200–250% → 6.78% to 8.66%; 250–300% → 8.66% to 10.22%; 300–400% → 10.22%; the required contribution percentage for 2027 is 10.22%. SCOPE OF THE 2027 TABLE: it prices coverage year 2027 wherever a 2027 coverage year is priced — the single-year pricer (runPlaygroundYear / pricePlaygroundYear under its statutory lookback convention, and acaCreditFor in its default mode) AND projected pricing for coverage year 2027 itself: the plan march (the Roth plan pricing behind runRothCompare, runRothFunding, runPlanYearDetail, and the optimizer) and the Playground projection (projectPlaygroundYears) price a projected 2027 on the 2027 table, because that table is published law for that year. It is NOT the fallback for 2028 or later: a coverage year after 2027 — specific or projected — prices on the 2026 table, the newest complete law row, and never on the 2027 percentages. Projected years at or before 2026 price exactly as before. The pricing paths that use the 2027 table are therefore exactly the paths pricing coverage year 2027; every other path prices the table stated above. DOCUMENTED SCOPE LIMIT — the enrollment-premium cap on the long-horizon credit (logged by the December-fix build, 2026-10-26; deliberately NOT built): Form 8962 caps each month's credit at the premium of the plan the household actually enrolls in, but the long-horizon plan march prices the credit against the benchmark (SLCSP) premium alone and does not cap it by a cheaper plan's premium — with one entered-premium exception: when the plan itself enters a marketplace premium under the health premium term (see the healthPremiumSemantics convention), that entered premium IS the enrollment premium for the march's years, and the retained credit is capped at it (R3-M2); the limit here governs only the benchmark-only march, where no premium is entered. The cap binds only on a deliberate below-benchmark enrollment (for example, choosing a bronze plan for HSA eligibility), which is a fact known at December time, not a plan-horizon fact — and the December projection console takes an enrollment-premium input and applies the cap on the surface where the draw is actually sized. Outside that entered-premium case the long-horizon credit logic and the saved Tax Plan record are unchanged; revisit this limit if the household enrolls below benchmark without entering the premium. RELATED DOCUMENTED NIT: Form 8962 rounds its annual required contribution to whole dollars while the engine prices in cents throughout (every surface, by design); the illustrated difference is about $0.26 on a $79,601-MAGI year — accepted as a rounding nit, not a defect. ENGINE REVIEW 6 — BELOW 100% OF THE POVERTY LINE: when a year's ACA MAGI is under 100% of the federal poverty line the credit is $0 under the standard §36B income test — the applicable-percentage arithmetic above never runs, because there is no band under 100% to interpolate. That $0 is the standard rule for coverage years 2026 and later: OBBBA §71302 (Public Law 119-21, July 4, 2025) repealed §36B(c)(1)(B) — the exception that once let a lawfully present household ineligible for Medicaid qualify for a credit below 100% — effective for tax years after December 31, 2025. A separate regulation, Treas. Reg. §1.36B-2(b)(6), survives that repeal: a household the Exchange estimated at 100%–400% of the poverty line keeps a credit even when actual income lands below 100%, provided advance payments were made — but it is NOT modeled, because the engine never receives the Exchange's estimate or the advance-payment fact and no input carries them. For 2025 coverage the (c)(1)(B) exception did exist and is NOT modeled either, and (b)(6) is likewise NOT modeled for 2025: the engine prices the standard $0 and says so (the year detail's aca block carries below100Fpl and an eligibilityNote naming the unmodeled exceptions), and no other exception is modeled in any year. NO INFERENCE: the engine never infers immigration status, Medicaid eligibility, or any special eligibility circumstance from the household's figures, and it never automatically assumes Medicaid coverage for a below-100% year — a $0 credit is not a coverage decision, and the AI adapter warns whenever a scenario has a below-100% year. Every plan-year row carries acaBelow100Fpl, the year detail's aca block carries below100Fpl and eligibilityNote, the plan result carries acaBelow100FplYears, and the single-year pricer and the adapter's yearly rows carry the same flags, so the simplification is visible everywhere the $0 surfaces instead of silent. OBBBA §71301 further narrows premium tax credit eligibility by immigration category from 2027 (lawful permanent residents and certain Cuban-Haitian entrants and Compact of Free Association residents only) — also not modeled, never inferred.";

/* Fresh-round finding 1 (build v135): the premium
   reconciliation. The behaviour this text describes is the
   shipped behaviour (simulateRothPlan's settlement in
   taxEngine.ts): annualSpending is separated into
   non-healthcare spending plus the net premium it embeds,
   and each ACA year's funded need carries that year's own
   priced net premium instead. */
export const ACA_PREMIUM_RECONCILIATION_SEMANTICS =
  "ACA premium reconciliation (plan march): the saved plan's annualSpending is a total that already includes a NET marketplace premium — the benchmark premium less the premium credit that figure implicitly assumes. The march therefore separates it: non-healthcare spending is annualSpending less the embedded net premium, and in each year someone is on the marketplace with a benchmark entered, the year's funded spending need is its (flex-adjusted) base need − the embedded net premium + that year's ACTUAL net premium (that year's benchmark − that year's own priced premium credit). The embedded net premium is a property of the plan, derived once from the plan's own configuration (acaEmbeddedNetPremiumFor in taxEngine.ts): the net premium of the plan's FIRST marketplace year with a benchmark, priced at that year's 400%-of-poverty-line cliff (benchmark − the credit priced at MAGI exactly at the cliff). It is not a saved field and not a strategy property: every candidate, scenario, and pricing path for the plan reconciles against the same amount, and a scenario that changes a benchmark re-prices its years' credits against the same embedded premium. The reconciliation runs INSIDE the year's settlement: the credit is a settlement feedback, iterated to a fixed point alongside the settlement's gains / pre-tax feedback (the credit depends on the year's MAGI, the MAGI on the draws, the draws on the funded need), so the funded need, the draws, and the priced credit describe the same year; a year whose settlement cannot reach an exact credit fixed point (a cliff-edge alternation) keeps its closest settlement and reports settlementConverged false — with the kept settlement's own ACA credit feedback residual carried on settlementMismatchCents.acaCredit (|created credit − assumed credit| of the kept settlement, in integer cents; $0 when the credit iteration converged or never engaged), so a credit-only failure is never reported as a non-converged year with all residuals zero, and with settlementRounds / settlementPasses (how many inner rounds / outer credit passes the kept settlement took) and settlementStopReason / settlementInnerStopReason (why each level stopped: converged, repeated-assumption, or iteration-limit) naming how the iteration ended. The mismatch's gains / pre-tax components keep their existing meaning, and the kept settlement itself is unchanged — the diagnostics describe the chosen settlement, never re-choose it. Consequences: an over-cliff year (priced credit $0) funds the FULL benchmark premium on top of the non-healthcare part — annualSpending + (embedded credit − $0) more than the unreconciled march funded — and a year whose credit exceeds the embedded assumption funds less; the signed per-year difference is reported on plan-year rows as acaPremiumAdjustment (with acaPremiumEmbedded and acaPremiumNet naming its parts), and the funding rows' spendingCents carry the reconciled need, so the funding identity foots exactly as before. The year's REPORTED credit (acaCreditKept / acaCreditCents) and the plan score are unchanged in kind: the credit is still priced on the year's final MAGI (after any gain harvest) and credited in the score identity; the harvest's own effect on the credit does not re-open the settlement, so a harvested year's funded premium is the settlement's priced credit, which can differ from the reported post-harvest credit by the harvest's credit effect alone. Years with nobody on the marketplace, no benchmark entered, or no spending need carry no adjustment. A plan whose inputs carry no embedded premium (acaEmbeddedNetPremium absent / null on a directly built RothPlanInputs) funds annualSpending verbatim in every year, bit-identical to before this contract version; the saved-plan path (planInputsFromSaved) always derives it when the plan has a marketplace year with a benchmark, so a saved plan with benchmarks entered re-prices under the reconciliation — its ending balances and lifetime figures move by the accumulated adjustments and must be re-derived, not compared against pre-v135 anchors.";

/* Build v208: the health premium term. The behaviour this
   text describes is the shipped behaviour (simulateRothPlan's
   settlement in taxEngine.ts, netCostBreakdown in
   rothOptimizer.ts, pricePlaygroundYear's readouts): the
   entered premiums are funded as a need of each retired year
   and added to the score as gross beside the credit. */
export const HEALTH_PREMIUM_SEMANTICS =
  "Health premium term (plan march, score, funding, Playground): the saved plan carries three entered annual amounts (healthPremiumAcaHouseholdCents — the marketplace premium when both spouses are on the marketplace; healthPremiumAcaSingleCents — the marketplace premium when exactly one spouse is on it, the spouse-only years included; one shared amount covers both one-spouse cases, so a primary-only year and a spouse-only year price the same entered single amount and different entered premiums for the two cases cannot be priced; healthPremiumMedicarePerPersonCents — the Medicare BASE premium per person on Medicare, Part B standard plus Part D base, EXCLUDING the IRMAA surcharge, which prices separately as its own need). When ANY of the three is entered the term is ACTIVE: annualSpending is read as spending EXCLUDING health premiums, the ACA premium reconciliation above does not engage, and each retired year (at or after the retirement age; a working year charges $0 — employer coverage years carry no premium term) funds its actual health premium ON TOP of its spending need. A marketplace year's gross premium is the applicable entered amount (household when both spouses are on the marketplace, single when exactly one is); a null applicable amount falls back to the year's benchmark. The funded marketplace amount is the NET premium: gross less the year's priced premium credit, the credit capped at the gross premium (Form 8962's enrollment cap — the entered premium IS the enrollment premium), iterated inside the year's settlement to the same credit fixed point the reconciliation uses, because the credit depends on the year's MAGI and the MAGI on the draws the need drives. The Medicare part is the entered per-person amount × the year's persons on Medicare (the same count the IRMAA surcharge charges on: the primary from 65, the spouse from her ACA end age), never reduced by any credit; a null per-person amount charges $0 for Medicare years. Each plan year reports healthPremiumGross and healthPremiumNet (dollars), each funding row carries the net as its own need (healthPremiumCents; spendingCents excludes it and totalNeedCents includes it, so the funding identity foots exactly as before), and the plan score adds the lifetime GROSS premium to the net-cost identity beside the ACA credit it subtracts (healthPremiumCents in runRothCompare, healthPremium in optimizer scores — the identity's net premium effect is therefore the lifetime NET premium, healthPremiumNetCents / healthPremiumNet). The credit the score subtracts is the credit KEPT: each year's retained credit (acaCreditKept / acaCreditCents, and the lifetime total built from it) is capped at that year's gross marketplace premium under the same enrollment cap (R3-M2) — before that cap the funding netted the capped credit while the retained credit stayed the uncapped benchmark-based figure, so the score's premium-minus-credit could go negative and invent a benefit beyond the premium paid whenever the entered plan cost less than the benchmark credit; with the cap the score's premium-minus-credit is the year's net marketplace premium, never below $0 on that leg. The cap applies whenever the term is active for an ACA-covered person — including when the applicable entered premium is explicitly $0, in which case that year's retained credit is $0 (R3, parity re-review: an explicit zero is an entered premium and activates the term, and before this fix such a year fell into the uncapped branch and kept the whole benchmark-based credit against a $0 premium); a plan that does not enter the term keeps the benchmark-based credit exactly as before. The single-year pricer takes the same term as request amounts (healthPremiumAcaAnnual, healthPremiumMedicarePerPerson, dollars) and reports healthPremiumGross / healthPremiumNet / cashLeftAfterHealthPremium readouts; the premium never enters that year's tax, MAGI, or net tax bill. The single-year pricer's 'enough for the year' comparison (cashLeftVsSpending) is cashLeftAfterHealthPremium minus annualSpending (R3-M3) — the spending excludes premiums, so the verdict charges the net premium before comparing; before R3-M3 the comparison ran off cashLeftAfterTax and overstated the verdict by the whole net premium whenever one priced, and the Playground's sticky strip and Tax-for-the-year card now render that same premium-charged comparison. When no premium prices the comparison is identical to the cash-left-after-tax form. All three saved amounts blank (null) = the term is not entered: every figure prices bit-identically to before this contract version, under the ACA premium reconciliation exactly as described above. Amounts are entered, never inferred: the engine does not derive a premium from a benchmark, a plan name, or any other saved field beyond the stated benchmark fallback for a null marketplace amount while the term is active.";

/* T6: the education-credit semantics. The behaviour this
   text describes is the shipped behaviour
   (educationCreditsFor + priceYear's federal-tax step in
   taxEngine.ts): one shared §25A step prices every surface,
   with the credit terms carried as dated law-row data
   (taxLaw.ts) rather than engine constants. */
export const EDUCATION_CREDIT_SEMANTICS =
  "Education credits (IRC §25A): qualified education expenses are entered as a list of per-student, per-calendar-year entries (educationStudents on the saved plan: each {year, expensesCents, aotcEligible}; the Playground prices the year's students via educationStudents: [{expenses, aotcEligible}] in dollars). The American Opportunity Tax Credit prices PER STUDENT the household marks aotcEligible — 100% of the first $2,000 of that student's expenses plus 25% of the next $2,000, a $2,500 maximum per student — and the Lifetime Learning Credit prices PER RETURN at 20% of up to $10,000 of the expenses of the students NOT claimed for the AOTC. The same student's expenses never support both credits (the §25A coordination rule): the engine prices both statutory allocations — AOTC for the eligible students plus the LLC over the remaining students, and the LLC alone over every student — and takes the allocation with the larger total benefit, naming the choice in every year output (educationChoice: aotc / llc / none). Both credits phase out ratably as the year's AGI runs through the §25A(d) range ($160,000–$180,000 married filing jointly, $80,000–$90,000 otherwise; MAGI here is AGI — the statute adds back only foreign-income exclusions the engine does not model). Credit amounts, expense caps, phase-out ranges and the refundable share are dated law-table data (the T1 mechanism: the aotc / llc / eduPhaseOut fields on each year's law row in taxLaw.ts), statutory and unindexed, so they deflate for plan years past the law row exactly like the NIIT thresholds. 40% of the AOTC after its phase-out is refundable (§25A(i)): it is reported separately (educationRefundable, per year and lifetime) and credited in the plan score identity beside the ACA premium credit, never netted into the year's federal tax; the nonrefundable portion (the AOTC remainder plus the LLC) reduces the year's federal income tax but never below $0 of income tax (it never offsets the NIIT — the Form 1040 ordering). The Playground's totalTax treats the refundable education credit the same way: totalTax is federalTax plus stateTax, so it does NOT subtract the refundable portion — the refundable credit is reported separately as educationRefundable and is never netted into totalTax (just as it is never netted into federalTax). REFUNDABLE-CREDIT DEPOSIT — the cash-flow timing and basis rule (Build D): in the plan march (the simulation behind runRothCompare, runRothFunding, runPlanYearDetail, and the optimizer), a year's refundable portion is received as cash at the start of the FOLLOWING plan year — the year's return is filed the next spring — and deposited into the taxable account at 100% basis: in the basis ledger it is an after-tax inflow (the basis dollars rise one-for-one; with basis tiers it merges into the inflow tier), so from that year on it funds spending and taxes and grows like any other taxable dollar. A refundable credit earned in the plan's FINAL year has no following year inside the plan, so it is included in that plan's ending taxable balance (added after the final year's growth, as the undeposited dollars themselves), and the final year's row reports that same ending balance. The funding identity therefore holds in every plan year: every refundable dollar the score credits is a dollar in a balance — no scored dollar is left undeposited. The single-year pricers (the Playground year, the execution year) carry no balances and only report the credit; work years price the credit in the year's tax AND deposit the refundable portion on the plan march's timing: the work-year roll-forward carries the year's refundable credit undeposited and lands it in the taxable balance at the start of the NEXT work year, at 100% basis, so it funds that year's spending and taxes and grows with the pool; a refundable credit earned in the roll's last work year is included in the quit-age taxable balance instead — and no work-year refund dollar vanishes from the balance sheet either. Blank / absent / empty educationStudents = no expenses entered = no credits, and every figure prices bit-identically to before. Expenses are entered, never inferred: the engine does not derive them from 529 balances, the college-years span, or any other saved field, and the aotcEligible mark is the household's declaration — the engine prices credit math and phase-outs, not enrollment eligibility. DECEMBER (contract v103): the December projection console prices the same shared step — its state carries the December tax year's students in the Playground shape (educationStudents: [{expenses, aotcEligible}] in dollars; null = no education input yet, pricing $0 of credits bit-identically to before), decemberCaseInputs passes them to pricePlaygroundYear instead of a hardcoded null, and the December filing settlement credits the refundable AOTC portion beside the ACA premium credit (netSettle = total tax − credit still due + excess APTC repayment − refundable education credit), never netting it into the floored federal tax. When no education expenses are entered, each December case carries excludesEducationCredits and the settlement is presented with that qualification, never as final while the credit is unpriced.";

/* T7: the alternative-minimum-tax semantics. The behaviour
   this text describes is the shipped behaviour (amtFor +
   priceYear's federal-tax step in taxEngine.ts): one shared
   §55 step prices every surface, with the AMT terms carried
   as dated law-row data (taxLaw.ts) rather than engine
   constants. */
export const AMT_SEMANTICS =
  "Alternative minimum tax (IRC §55, Form 6251): every priced year also computes a parallel tentative minimum tax, and the year's AMT owed is the excess of that tentative tax over the year's regular tax, never below $0. Alternative minimum taxable income (amti on the year outputs) starts from the year's regular taxable income — in an itemized year, the taxable income determined WITHOUT regard to the §68 limitation (the AMT tentative computation keeps using the unreduced figures; see the itemizedDeductionSemantics convention) — and adds back only the adjustments the engine has the quantities for (the core scope): the state-and-local-tax deduction actually taken — the year's itemized SALT after the §164(b)(7) cap (itemizedSaltAllowed) — in a year the itemized deduction won, and the standard deduction (base plus age-65+ add-ons) in a year the standard deduction won. The year's priced OBBBA §151(d)(5)(C) senior deduction amount is also added back in EITHER year: §151(d)(5)(C) is claimable whether or not the filer itemizes, and the 2025 Form 6251 instructions place its add-back in §56(b)(5)(D), the standard-deduction disallowance family. Mortgage interest and charitable contributions are not adjustments. The §55(d) exemption, its phase-out start and rate, and the 26% / 28% breakpoint are dated law-table data read from the priced year's own law row (the T1 mechanism): exemption $137,000 married filing jointly / $88,100 single or head of household with a 25% phase-out from $1,252,700 / $626,350 in the 2025 table (Rev. Proc. 2024-40), and $140,200 / $90,100 with a 50% phase-out from $1,000,000 / $500,000 in the 2026 table (Rev. Proc. 2025-32; the phase-out reset is §70107 of Public Law 119-21). The exemption is reduced by the row's phase-out rate for each dollar of AMTI above the row's phase-out start, never below $0. The tentative minimum tax (amtTentativeTax) taxes the excess of AMTI over the surviving exemption at 26% up to the row's breakpoint ($239,100 in 2025, $244,500 in 2026) and 28% above it, EXCEPT that the year's long-term capital gains and qualified dividends keep their preferential 0% / 15% / 20% rates under the capital-gain worksheet treatment (§55(b)(3)): those dollars are taxed on the same staircase as the regular tax, stacked on the year's regular-tax ordinary stack (regular taxable income minus the preferential dollars inside it) against the year's own capital-gains thresholds — Form 6251 Part III (lines 20 / 27) imports the stack amounts from the regular-tax Qualified Dividends and Capital Gain Tax Worksheet, so the thresholds are consumed by the regular ordinary stack, not by the ordinary portion of the AMT taxable excess; the AMT taxable excess still controls the total amount subject to the tentative tax. The regular tax the tentative tax is compared against is the year's income tax (ordinary plus capital-gains) after nonrefundable credits; the NIIT is not part of that comparison (it is a separate tax, never on Form 6251) and is added beside the AMT. AMT owed (amtOwed per year, amtCents per compare scenario, lifetimeAmt on the plan result) is INSIDE the year's federalTax and therefore inside totalTax and the plan score identity — the lifetime and scenario AMT figures name the component of the tax total and are never counted a second time. No new input exists for AMT: it prices from the year's own priced quantities on every surface (plan years, funding rows, compare, optimizer, Playground) with no opt-in, and a year whose tentative tax does not exceed its regular tax owes $0 and prices bit-identically to before this build. NAMED LIMITATIONS — adjustments and preferences the engine has no inputs for are NOT modeled and no inputs are invented for them: the incentive-stock-option bargain element (§56(b)(3)), tax-exempt interest from private-activity bonds (§57(a)(5)), depreciation differences (§56(a)(1) / (g)), other §56(a) recomputations (passive activities, installment sales, long-term contracts), the AMT foreign tax credit, and the §53 credit for prior-year minimum tax. A household with those items can owe more AMT than the engine prices.";

/* Round-5 fix 1: unpaid tax. The behaviour this text
   describes is the shipped behaviour (taxEngine's settleYear
   debit chain and its two reprice-delta chains): every debit
   is capped at the balance it draws from, and the remainder
   after the last balance is reported, never discarded. */
export const UNPAID_TAX_SEMANTICS =
  "Unpaid tax: a year's priced tax bill is paid from surplus income cash first, then from the accounts in the engine's debit order (the payTaxFrom channel, conversion withholding, then debits from Taxable below the protect-minimum, Pre-tax, and Roth). Each debit takes at most the balance it draws from; if every balance is exhausted with part of the bill still owed, that remainder is the year's UNPAID TAX — reported per year as unpaidTax on the plan-year rows (runPlanYearDetail, dollars) and unpaidTaxCents on the funding rows (runRothFunding) and per scenario as the lifetime unpaidTaxCents (runRothCompare), never treated as paid: the assessed tax fields (federalTax / stateTax / penalty / irmaaPaid, and totalTaxCents in the compare) carry the full liability either way, the funding sources carry only amounts actually applied, and the funding identity foots as sources + spendShortfallCents + unpaidTaxCents = totalNeedCents. Unpaid tax is distinct from spendShortfall (unfunded SPENDING): a year can owe unpaid tax with its spending fully funded, whenever income it does not control (for example Social Security or pension income) is taxed after the accounts have run out. It is $0 in every year whose balances cover the bill.";

/* Re-audit SHOULD S-8 (the documentation half of audit S-10,
   contract v127's definition; surfaced by this build): the
   split of a priced year's pre-tax draw into its spending
   component and its tax-bill component. The behaviour this
   text describes is the shipped behaviour (the year detail
   in taxEngine.ts: extraPreTaxDraw is assembled as the
   settlement's spending draw plus its pre-tax tax debits,
   and runRothCompare's readout has read only the spending
   component since the S-10 fix) — this constant makes the
   contract state it, and the pricing responses now carry
   the two components beside their total so a consumer can
   see the split instead of re-deriving it. */
export const PRETAX_DRAW_SPLIT_SEMANTICS =
  "Pre-tax draw split (audit S-10; contract v127 definition, documented and surfaced under re-audit SHOULD S-8): a priced plan year's total pre-tax draw beyond its RMD and conversion — extraPreTaxDraw on the year's detail (dollars on the plan-year rows, extraPreTaxDrawCents on the compare year readouts and the funding rows) — is exactly the sum of two components, and every response that carries the total carries the components beside it under the same names (pretaxSpendingDraw / pretaxTaxDebit, with the Cents suffix where the response is in cents). pretaxSpendingDraw is the pre-tax draw for SPENDING alone: money out of pre-tax BY CHOICE to fund the year's spending. pretaxTaxDebit is the pre-tax debits that paid the TAX BILL alone (the settlement's pre-tax legs of the debit chain that pays the bill — the overflow and reprice-delta debits): it is NOT money out by choice. extraPreTaxDraw = pretaxSpendingDraw + pretaxTaxDebit, and that total is the amount the year's priced AGI actually carries as its extra pre-tax draw. The two readouts that historically shared a name are built from different sides of this split and are NOT the same quantity: runRothCompare's pretaxOutByChoiceCents is the year's conversion plus pretaxSpendingDraw ONLY — the tax debit is excluded, because it is not money out by choice — while runRothFunding's pretaxDrawCents is the year's APPLIED pre-tax funding source: the spending draw plus every pre-tax amount applied to the tax bill (conversion withholding including its penalty gross-up, and the pre-tax debits). The funding figure therefore counts conversion withholding that the priced total does not (withholding is part of the conversion itself, already inside conversionCents), so pretaxDrawCents and extraPreTaxDrawCents agree in a converged year with no conversion withholding and no harvest tax payment from pre-tax (the S-10 worked example is such a year) and can differ otherwise; neither figure is derived from the other. An RMD is in neither component and in neither readout's draw — it is its own line. The split is display only: no score, ranking, delta, or funding source is derived from the components, and no pricing reads them.";

/* Security-hardening S1 (round-5 security review; the user chose
   option C, 2026-10-19): the plaintext-backup authenticity
   line. The warning half shipped with the hardening batch (a
   plaintext payload is not authenticated; its key check is a
   compatibility check only); this text now states the MAC
   half, shipped as the follow-on build: payloads carry a keyed
   authenticity MAC, verified at restore, with the pre-MAC
   compatibility rule and the honest scope of the guarantee —
   the key ships with the app, so the MAC is tamper/corruption
   detection, not proof of origin. The behaviour this text
   describes is the shipped behaviour (backupMacCore +
   restoreCore's preflight + the restorebackup handler). The
   .mstbak statement stays scoped to what its authenticated
   encryption actually provides — tamper evidence on
   decryption — not origin authentication. */
/* Security round-2, finding 4 (restore preflight validation):
   restorebackup enforces the ordinary writers' value invariants
   during preflight, before the atomic replacement, so a payload
   cannot restore a value no writer would ever store. The
   behaviour this text describes is the shipped behaviour
   (restoreCore's preflightRestoreBackup + the restorebackup
   handler, whose settings loop re-encrypts every key on
   restoreCore's ENCRYPTED_AT_REST_SETTING_KEYS list — finding
   3's list, spending_import_settings_v1 included). */
export const RESTORE_VALIDATION_SEMANTICS =
  "Restore validation: restorebackup's preflight enforces the ordinary writers' invariants before anything is written, and a payload that violates one is REFUSED with a plain reason and zero writes — the restore never lands a value the app's own writers would reject. Every amount whose writer requires it nonnegative must be nonnegative in the payload: yearly expense and yearly expense version expectedCents, monthly bill and monthly bill version amountCents, monthly summary cashOutCents, and monthly one-off and cash-out item amountCents. (Transaction amounts and Net Worth balances stay signed — their writers accept negatives, for refunds and debts.) Every other backed-up field's own writer rule holds too (contract v60 sweep): the yearly dueMonth is 1–12 or null; names are 1–120 chars (bills and yearly expenses) or 1–80 (Net Worth accounts); descriptions are 1–200 chars; paid-by and account labels are 1–60 chars; categories are 1–60 chars (1–40 on transactions); notes are at most 300 chars (monthly bills), 1000 (one-offs and cash-out items), or 500 (Net Worth snapshots); a stored bank transaction id is 1–200 chars; every stored flag (keepLightsOn, backfillBeforeFirstVersion, collapsed, custodial, archived) is the integer 0 or 1; row ids and foreign keys are positive; and a balance for a property or custodial account carries no tax-bucket split, because the snapshot writers store those balances whole. These field rules are the shared fieldValidators fragments the writers themselves use, so the two sides cannot drift. Settings with typed writer parsers are validated as those parsers validate them: opening_reserve_cents must be a valid integer number of cents (a value such as 'not-a-number' refuses the restore instead of being stored verbatim and producing NaN downstream), nw_target_cents must be a positive integer number of cents, and reserve_start_month must be a real month (YYYY-MM) or blank. Named exclusions: settings values other than those three scalar typed settings ride as opaque blobs (their writers validate structured objects at save time and their readers parse leniently), an unknown setting key is carried verbatim, and server-assigned values (sortOrder, createdAt timestamps) are carried without range checks. The Net Worth account bucket field is a legacy column no current writer writes, and it is validated, not excluded (contract v94): a bucket value carrying the enc:v1: prefix is refused at preflight unless it genuinely decrypts under this app's encryption key in the bucket field's own context (the context the export path decrypts it under) — an undecryptable prefixed bucket would otherwise be stored verbatim and break every later export — while a plaintext bucket always restores. A value for an encrypted-at-rest setting that still carries the enc:v1: prefix is guarded by the restore's decrypt-verification instead (older exports carried some values as ciphertext). Separately, every setting on the encrypted-at-rest list (restoreCore's ENCRYPTED_AT_REST_SETTING_KEYS — opening_reserve_cents, the encryption key check, the saved retirement and Roth planner blobs, and BOTH import-settings blobs, spending_import_settings_v1 and nw_import_settings_v1, BOTH encrypted sticky entry defaults, and — contract v90 — the December projection blob december_projection_v1 and the Roth/Playground UI-state blob roth_ui_state_v1) is stored encrypted at rest immediately on restore, never as the backup's plaintext.";

export const BACKUP_AUTHENTICITY_SEMANTICS =
  "Backup authenticity: exportbackup returns the complete dataset as a PLAINTEXT payload, and restorebackup replaces the entire dataset with a payload it is handed. Every payload exportbackup writes carries an authenticity MAC (the authenticityMac field: a keyed HMAC-SHA-256 over the payload's contents), and restorebackup verifies it before writing anything. A payload whose MAC does not verify is REFUSED with an authenticity error — its contents were changed or corrupted after export — and nothing is restored. A payload carrying NO MAC — every backup written before MAC signing — still restores, and the restore result labels it UNAUTHENTICATED (authenticated: false): nothing in it proves its contents are unmodified since export, so restore one only from a source you trust, state plainly before restoring that the file is unauthenticated, and confirm with the user — restoring replaces everything. What the MAC proves, and what it does not: the MAC key ships with the app — the same key in the live app and the packaged build, which is what lets a backup verify on either side — so the MAC is tamper and corruption DETECTION, not proof of origin: it catches any change made without recomputing the MAC with the app key (a hand-edited figure, a truncated or damaged file, a payload assembled by other software), but anyone holding the app could in principle compute a valid MAC for altered contents, so it is not a signature and does not prove who made the file. The payload's encryption key check is unchanged and remains a COMPATIBILITY check only — it shows the payload was made under this app's encryption key, so the values it carries will decrypt here; it says nothing about the file's contents. Encrypted backup files (backup-*.mstbak, created by createBackupNow) are integrity-protected by their authenticated encryption: a modified .mstbak fails decryption instead of restoring altered figures; the plaintext payload inside an .mstbak carries the same MAC, and the same restore rule applies to it.";

/* A-14: the basis-tier rules as one statement (the schema's
   superRefine enforces the sum; the engine consumes tiers
   highest-basis first and prices the pool from the tiers
   alone when they are present — taxableBasisPct applies only
   to the single-pool shape). */
export const TIER_SEMANTICS =
  "taxableTiers: up to six slices of the taxable pool; sharePct values must sum to 100 (±0.01); sales consume the slices highest-basis first; when tiers are present they replace taxableBasisPct.";

/* Playground dividend-pair guard (projection solidity check,
   2026-10-21): the Playground single-year dividend derivation,
   stated as its own convention. The behaviour this text
   describes is the shipped behaviour (pricePlaygroundYear in
   rothOptimizer.ts) — this constant only makes the contract
   state it, including what happens on the impossible pair
   (qualified entered greater than the total) and, since
   contract v143 (re-audit SHOULD S-10), the clamp's tax
   consequence on a worked sample-household example, and,
   since contract v149 (S-3), the reinvested-yield
   treatment of a loaded saved-plan year, and, since
   contract v150 (S-4), the inflation treatment of a
   future year, and, since contract v154 (N-1), the
   reciprocal beneficiary fact's carriage through the
   Playground prefill, the paste payload, and this
   request. */
export const PLAYGROUND_YEAR_SEMANTICS =
  "Playground year — dividends: the single-year pricer (runPlaygroundYear / pricePlaygroundYear) takes the two dividend dials exactly as printed on the tax forms. The Ordinary dividends input (ordinaryDividends) is the TOTAL ordinary dividends for the year — the Form 1099-DIV box 1a figure (Form 1040 line 3b) — and the Qualified dividends input (qualifiedDividends) is a subset of that total — the box 1b figure (Form 1040 line 3a) — never an amount on top of the total. The pricer derives the non-qualified part as nonQualifiedDividends = max(0, ordinaryDividends − qualifiedDividends): the non-qualified part rides the ordinary stack and the qualified part rides the gains (preferential) stack, so the entered total is counted once. On a real Form 1099-DIV the qualified figure cannot exceed the total; when qualifiedDividends is entered greater than ordinaryDividends, the derivation floors the non-qualified part at $0 and the excess is not counted as non-qualified dividends. The qualified part itself is also clamped to the total before pricing (audit S-8 + S-11, contract v137): the qualifiedDividends the pricer prices and reports is min(qualifiedDividends, ordinaryDividends), so on an impossible pair the entered total prices exactly once, all of it on the preferential stack, and the excess is counted on neither stack — it never enters AGI, MAGI, or the ACA / NIIT bases. The December projection console applies the same clamp per dividend pair (its year-to-date pair and each case's still-to-come pair separately, in decemberCaseInputs) and warns on an impossible pair the same way — and the Playground shows a note on the form in that case, so the impossible pair is flagged instead of silently priced. SURFACED CLAMP INPUTS (re-audit SHOULD S-7): the Playground result also carries the literal pair as entered — ordinaryDividendsEntered and qualifiedDividendsEntered, the two dial values exactly as supplied to the pricer — beside the clamped qualifiedDividends it priced, plus qualifiedDividendsWasClamped (true exactly when the entered qualified figure exceeded the entered total) and qualifiedDividendsExcess (the entered amount above the total, $0 when the pair was possible), so a consumer can see both what was entered and what the clamp did; the entered fields are echoes of the pricer's own inputs, never a recomputation of the clamp. TAX CONSEQUENCE OF THE CLAMP (re-audit SHOULD S-10): the clamp is worth real tax whenever the excess would have priced above the 0% capital-gains space. Worked example, on the fictional sample household (server/src/sampleHousehold.ts): its filed pair — total $20,000, qualified $15,000 — entered TRANSPOSED (total $15,000, qualified $20,000; an impossible pair, excess $5,000), priced for 2043 (the primary, born 1968, is 75; the spouse, born 1970, is 73) with the household's other sample figures — taxable interest $1,500, both sample Social Security benefits ($48,000 and $30,000, each from age 67; $66,300 of them taxable), both spouses on Medicare, and the sample $1,500,000 pre-tax balance drawing its $60,975.61 RMD — prices under the clamp at qualified $15,000 and non-qualified $0, with AGI $143,775.61 and a federal tax of $12,103.41. Had the entered $20,000 priced whole, as it did before the clamp, the same year prices at AGI $148,775.61 and a federal tax of $12,853.41 (reproducible today by entering the possible pair total $20,000 / qualified $20,000, whose stacks are identical), so the clamp's tax consequence on this pair is exactly $750.00 — the $5,000 excess, which sits wholly in the 15% preferential bracket in this year, is not taxed at all. The tax suite's playground-dividend-clamp-consequence-s10 fixture pins every figure in this example. REINVESTED YIELD (S-3, contract v149): the pricer also accepts an optional yieldReinvested flag, supplied by the saved-plan-year loader (and carried by the paste payload and the runPlaygroundYear request). A year loaded from a saved plan carries the plan march's priced yield as its interest and ordinary-dividends dials; the march REINVESTED that yield — it stays inside the taxable balance and counts $0 in the march's funding ledger — and the loader's stock-sale and pre-tax dials are already the march-sized amounts that funded the year's spending and tax. When yieldReinvested is true, the yield prices as income in full (AGI, MAGI, federal and state tax, and the ACA credit are exactly as without the flag) but cashIn EXCLUDES interest + ordinaryDividends, and the result carries yieldReinvested and reinvestedYield (the excluded amount, $0 when the flag is absent or false) — so the loaded year's cash left is the cash the march actually funded, not that cash plus the reinvested yield spent a second time. Absent or false, cashIn counts the yield as cash exactly as before. The tax suite's tax-engines-playground-loaded-plan-yield-s3 fixture pins the corrected cash left on the fictional sample household's loaded years 2026 (yield $21,500) and 2030 (yield $26,133.39). INFLATION (S-4, contract v150): the pricer also accepts an optional inflationPct — the annual inflation rate, in percent, at which the priced year's statute-fixed dollar amounts are deflated, exactly the treatment the plan march (simulateRothPlan) applies: the shared priceYear pass deflates the §86 Social Security thresholds, the §1411 NIIT thresholds, the senior-deduction amount and phase-out, the SALT cap figures, and the other statute-fixed amounts of the law row by the years between the priced year and the law row, and the IRMAA tier lines for the premium year (taxYear + 2) are graded on the same deflated basis the march grades them. Supplied, a future year therefore agrees with the march on taxable Social Security, federal tax, and NIIT, and the cliff / bracket fill solvers — which price through this same pricer — solve to the march's conversions; the result carries inflationPct, the rate actually priced with. The Playground supplies the saved plan's own inflation rate (inflation's home record is the Tax Plan; there is no second Playground dial), falling back to the plan default of 2.5% when no plan rate is stored, and the paste payload carries the rate so a replayed paste reprices the same deflated amounts. Absent or null, the year prices exactly as before — statute-fixed amounts at their undeflated law-row values. The tax suite's tax-engines-playground-inflation-s4 fixture pins the agreement on the fictional sample household: a standalone 2035 bundle whose Social Security sits in the §86 phase-in (taxable Social Security and tax agreeing with the march's own per-year pass, with the undeflated control priced beside it), the same bundle at 2043 (the taxable-Social Security gap grown with the horizon), and the sample plan march's own 2043 year loaded the loader's way (NIIT and federal tax agreeing with the march). CASH AND ROTH FUNDING (S-6, contract v151): the pricer also accepts two optional funding inputs — cashDraw (money taken out of the cash sleeve for the year's spending) and rothDraw (money taken out of the Roth accounts for the year's spending). Each is priced as its own source: a cash draw is the household's own cash coming back — no sale, no gain, no income — and a Roth draw is a distribution of already-taxed money, treated as tax-free funding exactly as the plan march's funding ledger treats its Roth draws. Neither draw enters the tax pricing at all: not AGI, not MAGI or the ACA / IRMAA bases, not the gains stack, not any tax. The draws count ONLY in cashIn, as spendable funding beside the pre-tax spending draw, and the result carries cashDraw and rothDraw (the amounts counted, $0 when none was supplied). Before S-6 the Playground had no input for either, so a year funded from cash or Roth showed no funding for the money that actually paid its spending and its 'enough for the year' verdict read short by the whole draw — the mirror image of the M-2 conversion defect. Worked example, on the fictional sample household (server/src/sampleHousehold.ts): a 2026 year (MFJ, ages 58 / 56) whose entered income is the household's filed figures — interest $1,500, ordinary dividends $20,000 of which $15,000 qualified — plus $80,000 of tax-exempt interest, against the sample $180,000 of annual spending, prices AGI $21,500 and federal tax $0 (the AGI sits under the $32,200 standard deduction), cash in $101,500, and a verdict of −$78,500 (short). The same year with cashDraw $100,000 prices cash in $201,500 and a verdict of +$21,500 (enough), with AGI, MAGI ($101,500), and tax identical — and rothDraw $100,000 instead of the cash draw prices the identical verdict, as does the two draws split $60,000 / $40,000. The tax suite's tax-engines-playground-cash-roth-funding-s6 fixture pins every figure in this example. LOADED-YEAR CARRYFORWARD (follow-up #4, contract v153): the saved-plan-year loader fills the four S-2 carry-in dials from the loaded march year's own ledger lines — the federal pair from the year's detail (lossCarryInSt / lossCarryInLt) and each character's Washington-attributable portion from the detail's Washington carry-in lines (lossCarryInWaSt / lossCarryInWaLt, surfaced on RothYearDetail by this build with lossCarryOutWaSt / lossCarryOutWaLt beside them; before them the detail surfaced only the absorbed Washington part, lossWaAbsorbed, so the Washington half had no source) — so a loaded year nets its gains and claims its §1211(b) allowance exactly as the march priced them, Washington excise included. Before this build the loader copied no carry-in at all, so the loaded year priced its gains gross and its ordinary income without the allowance. The Washington half is not optional detail: on a Washington year whose gains absorb a Washington-attributable carry-in, a loader that copies only the federal pair prices the identical federal figures but overstates the Washington tax by the 7% excise on the absorbed Washington part. Worked example, on the fictional sample household (server/src/sampleHousehold.ts): a 2026 MFJ saved year at the settlement's worked-example ordinary-income level, with a $3,000 long-term carry-in, no gains and no conversions — the march prices AGI $77,000, taxable income $44,800, federal tax $4,880, and ACA MAGI $77,000; the pre-fix loaded year priced taxable $47,800 and federal tax $5,240 (AGI and ACA MAGI $3,000 high, tax $360 high), and the loaded year now reproduces the march row exactly. Washington leg, the same household as a Washington-resident plan entering a $200,000 fully Washington-attributable long-term carryforward (no yields, 0% basis, $500,000 of annual spending): the 2030 march realizes $539,984.46 of gains, absorbs the whole carry-in (all of it Washington-attributable), and prices an excise base of $339,984.46, taxable Washington gains of $61,984.46, and a state tax of $4,338.91; the loaded year reproduces those figures exactly, while a federal-only copy prices the same federal tax but a state tax of $18,338.91. No pricing changed anywhere: the detail lines are display-only surfacing of the ledger the march already threaded, and every plan year with no Washington attribution reads $0 on all four. The tax suite's tax-engines-playground-loaded-plan-carry-in-followup4 fixture pins every figure in both legs. SPOUSE'S RMD AND THE RECIPROCAL BENEFICIARY FACT (N-1, contract v154): the pricer also accepts the spouse's own prior-Dec-31 pre-tax balance (pretaxBalanceSpouse) — the spouse's RMD then prices on the spouse's own clock beside the primary's — and the reciprocal beneficiary fact (primarySoleBeneficiaryOfSpouse: the primary is the sole beneficiary of the SPOUSE's pre-tax accounts), which ALONE selects the spouse's RMD table: the Joint and Last Survivor Table when it is true and the primary is more than 10 years younger than the spouse, the Uniform Lifetime Table otherwise. spouseSoleBeneficiary states the opposite direction (the spouse is the PRIMARY's sole beneficiary) and selects only the primary's table; it never establishes reciprocity. The Playground's 'Start from my numbers' prefill carries BOTH facts from the saved plan record, as it carries the split balances — before this build it carried only spouseSoleBeneficiary, so a prefilled year priced the spouse's RMD on the Uniform table even when the record established that the primary is the spouse's sole beneficiary; the remembered Playground form, the paste payload, and this request now carry the reciprocal fact (and this request also accepts the spouse's balance, which it never accepted before), so every Playground surface prices the same spouse RMD the plan record describes. Absent or null, the fact is not established and the spouse's RMD prices on the Uniform table, exactly as before. Worked example (a synthetic case, not any household's figures): a 2026 joint year, the spouse aged 90 with a $500,000 prior-Dec-31 pre-tax balance and the primary aged 75 — with the reciprocal fact established, the spouse's RMD prices on the Joint table at $500,000 ÷ 15.4 = $32,467.53; without it, the same year prices on the Uniform table at $500,000 ÷ 12.2 = $40,983.61 — $8,516.08 more of forced income. The tax suite's tax-engines-playground-spouse-rmd-reciprocal-n1 fixture pins every figure in this example. PRE-TAX SPENDING DRAW (R3-M1, engines review round 3, contract v155): the pricer has priced the pre-tax money-out split since M-2 — conversion (ordinary income, never spendable cash) and spendingDraw (ordinary income AND cash in) — and the December console has supplied the draw since the split, but the Playground's form path never got the draw half: its one money-out dial fed the conversion alone, its saved-year loader folded the year's extra pre-tax draw into that conversion dial, its projection-year loader dropped a draw-mode year's amount (which rides the inputs' spendingDraw), and the paste payload omitted the draw entirely, so a draw year priced through the Playground counted none of the draw as cash in and the two views disagreed by the entire draw. The form now carries the two dials separately (a Pre-tax draw for spending dial beside the Conversion dial), and the remembered form, the saved-year loader (the conversion on its own dial, the march's extra pre-tax draw on the draw dial), the projection-year loader, the projection template, and the paste payload all carry the split; this request likewise accepts spendingDraw (dollars, OPTIONAL — absent prices the year exactly as before, its money out all conversion), and the result echoes spendingDraw beside conversion so a consumer can see the split it priced. The two fill solvers still vary the conversion dial alone, with any draw held fixed. Worked example (the round-3 settlement's, its draw constructed arithmetically from the fictional sample household in server/src/sampleHousehold.ts — four times the household's filed ordinary dividends): a 2026 joint year, ages 60 / 49, no other income, credits, premiums, or state tax, taking that amount as a pre-tax draw prices federal tax of $5,240 (the draw less the $32,200 standard deduction, taxed $2,480 at 10% and the rest at 12%), cash in equal to the whole draw, and cash left after tax of $74,760; the same amount sent as a conversion prices the identical $5,240 of tax with cash in $0 and cash left −$5,240 — the Playground's pre-fix reading of the draw year. A mixed year — the filed ordinary dividends taken as a conversion on top of the same draw — prices both as income (AGI $100,000, federal tax $7,640) while cash in counts the draw alone, so cash left is $72,360: the conversion is income but not cash in, and the draw is both. The tax suite's tax-engines-playground-spending-draw-r3m1 fixture pins every figure in both examples. ENOUGH-FOR-THE-YEAR VERDICT AND HEALTH PREMIUMS (R3-M3, engines review round 3): the pricer's 'enough for the year' comparison (cashLeftVsSpending, returned whenever annualSpending is supplied) is cashLeftAfterHealthPremium minus that spending — NOT cashLeftAfterTax minus the spending. The annual spending the comparison runs against EXCLUDES health premiums (the health premium term reads it that way), so the cash compared against it is the cash left after the year's NET health premium: cashLeftAfterTax less healthPremiumNet. Before R3-M3 the pricer computed cashLeftAfterHealthPremium but subtracted the spending from cashLeftAfterTax, and the Playground's sticky strip repeated the same subtraction in its own display arithmetic, so the strip and the Tax-for-the-year card agreed with each other (S-7) while both overstated the verdict by the whole net premium whenever a premium priced. Worked example (the round-3 settlement's, on the fictional sample household's joint filing pattern): both spouses on Medicare, no taxable income, a $61,000 cash draw (cashDraw — tax-free funding, so cash left after tax is the whole $61,000), $60,000 of annual spending excluding premiums, and an entered Medicare premium of $4,000 per person — the net premium is $8,000, cash left after health premiums is $53,000, and the corrected verdict is −$7,000 (short); the pre-fix verdict read +$1,000, a false surplus of exactly the omitted premium. A marketplace year charges only the NET premium the same way (gross less the credit cash toward it), and a year with no premium entered prices the comparison bit-identically to before (the net premium is $0, so the two cash-left figures are one). The tax suite's tax-engines-playground-verdict-health-premium-r3m3 fixture pins every figure in this example. ITEMIZED DEDUCTIONS IN THE PASTE (P-M2, parity audit, contract v156): the request has accepted the four itemized deduction components (itemizedMortgageInterest, itemizedSaltPaid, itemizedCharitable, itemizedOther) since the T5 build, and the pricer prices them through the shared greater-of rule — but the paste payload this action emits (pastePayload / pasteText) omitted all four, the paste field list did not name them, and the paste parser refused them as unknown fields, so the action's own emitted paste could not reproduce its own result: an itemized year replayed through the paste priced on the standard deduction instead. The payload now carries all four components (always present, null when unset), the parser accepts them (a paste written before this contract version carries none of the four keys and loads with them absent — no itemized amounts entered, the standard side, exactly as before; a present value must be a valid non-negative dollar figure or the whole paste is refused), the Playground's paste loader sets the four itemized dials from them (a paste now also clears stale itemized amounts the form happened to hold, instead of repricing with the previous form's), and this response's paste payload schema carries them, so the emitted pasteText round-trips the priced year. Worked example (the parity settlement's, on the fictional sample household's filing pattern): a 2026 joint year, ages 58 / 56, whose only income is $200,000 of other ordinary income, with itemized components of $25,000 mortgage interest, $15,000 of state and local taxes paid (under the $40,400 SALT cap, so fully allowed), no charitable contributions, and $10,000 of other itemized deductions — an itemized total of $50,000 against the $32,200 standard deduction — prices AGI $200,000, deductions $50,000 on the itemized side, taxable income $150,000, and federal tax $22,424; the pre-fix paste replay of the same year priced deductions of $32,200 on the standard side, taxable income $167,800, and federal tax $26,340 — $3,916 more tax, the $17,800 deduction difference priced wholly at the year's 22% marginal rate. The tax suite's tax-engines-playground-paste-itemized-pm2 fixture pins every figure in this example. ENROLLMENT PREMIUM IN THE PASTE (P-M3, parity audit, contract v157): the request has accepted acaEnrollmentPremiumAnnual (the premium of the plan actually enrolled in) since build v193, and the pricer's filing settlement caps the final allowable credit at it — but the paste payload this action emits (pastePayload / pasteText) omitted it, the paste field list did not name it, and the paste parser refused it as an unknown field, while the payload DID carry its health-premium twin (healthPremiumAcaAnnual, which prices the premium readout and never the cap), so the action's own emitted paste could not reproduce its own settlement: a capped year replayed through the paste priced the credit uncapped. The payload now carries the enrollment premium (always present, null when unset), the parser accepts it (a paste written before this contract version carries no such key and loads with it absent — no cap on the settlement credit, exactly as before; a present value must be a valid non-negative dollar figure or the whole paste is refused), and this response's paste payload schema carries it, so the emitted pasteText round-trips the priced settlement. On the Playground form the fact has no dial of its own: buildPgInputs supplies both premium facts from the one marketplace-premium dial and the paste loader sets that dial on every paste, so a form-originated paste — where the two facts are that one dial's value — round-trips the cap through the form exactly, and the canonical parse-then-price round-trip carries the two facts separately, as this request does. Worked example (the parity settlement's figures, its benchmark constructed on the fictional sample household in server/src/sampleHousehold.ts): a 2026 joint year, ages 58 / 56, household of 2, whose only income is other ordinary income of four times the household's filed ordinary dividends, against a benchmark premium constructed so the priced credit is exactly $15,000 — the benchmark less the top band's 9.96% of that MAGI — with an enrollment premium of $12,000 (three fifths of the filed dividends), advance credit taken of the same $12,000, and a distinct marketplace health premium of $25,000 (the sample couple benchmark) entered as the premium readout's own fact. The original year prices federal tax $5,240 (the income less the $32,200 standard deduction, $2,480 at 10% and the rest at 12%), its final credit capped at the $12,000 enrollment premium so no credit is still due and no repayment is owed, a net tax bill of $5,240, cash left after tax of $74,760, a net health premium of $13,000 (the $25,000 gross less the $12,000 advance taken), and cash left after health premiums of $61,760. The pre-fix paste replay of the same year priced the final credit uncapped at $15,000 — $3,000 of it still due — a net tax bill of $2,240 and cash left of $77,760, $3,000 too high (cash left after health premiums likewise $3,000 too high at $64,760), while the health premium readout itself was unchanged. The tax suite's tax-engines-playground-paste-enrollment-premium-pm3 fixture pins every figure in this example. ANNUAL SPENDING IN THE PASTE (P-S2, parity audit, contract v158): the request has accepted annualSpendingCents since build v126, and the pricer returns the 'enough for the year' comparison (cashLeftVsSpending, with the annualSpending it ran against echoed beside it) whenever a spending figure is supplied — but the paste payload this action emits (pastePayload / pasteText) omitted annualSpending, the paste field list did not name it, and the paste parser refused it as an unknown field, so the action's own emitted paste could not reproduce its own verdict: a replayed year carried no spending at all, and on the Playground form the comparison fell back to the live record's spending (buildPgInputs resolves the record's figure when the loaded year carries none of its own), repricing the verdict against a figure the copied year never priced with — while on the parse-then-price path the replay returned no comparison at all. The payload now carries the annual spending (always present, null when the priced year carried none), the parser accepts it (a paste written before this contract version carries no such key and loads with it absent — no spending carried, and the loader resolves the comparison's spending exactly as before; a present value must be a valid non-negative dollar figure or the whole paste is refused), the Playground's paste loader holds the pasted figure as the loaded year's spending — the comparison prices it ahead of the Spending dial and the record until the user edits that dial or loads another year, and a paste never writes the record itself, so the dial keeps showing the record's own figure — and this response's paste payload schema carries it, so the emitted pasteText round-trips the priced verdict. The spending still never enters the tax: the priced year and every replay price identical tax, MAGI, and cash left, with only the verdict moving. Worked example (the parity settlement's, on the fictional sample household in server/src/sampleHousehold.ts): a 2026 joint year, ages 58 / 56, whose only income is other ordinary income of four times the household's filed ordinary dividends, priced against the household's sample annual spending, prices federal tax $5,240 (the income less the $32,200 standard deduction, $2,480 at 10% and the rest at 12%), cash left after tax of the income less that tax, and a verdict of that cash left less the sample spending. Replayed the pre-fix way under a record whose spending is four fifths of the sample figure, the same year prices the identical tax and cash left but a verdict one fifth of the sample spending too high; replayed through the parse-then-price path it returned no verdict at all. The tax suite's tax-engines-playground-paste-annual-spending-ps2 fixture pins every figure in this example. GAIN HARVEST FACTS (P-S3, parity audit, contract v159): the pricer has sized a gain harvest since build v113 whenever it is given the two harvest facts — harvestPoolAmount (the taxable pool available to sell, dollars) and harvestPoolBasisPct (that pool's blended basis, in percent): the harvest is the largest gain, capped by the pool's unrealized gain (the pool less its basis dollars), whose addition to the year's gross gains leaves the gains priced at 15% and at 20% unchanged, so every harvested dollar lands inside the 0% capital-gains band and rides the gains stack into AGI, MAGI, the NIIT base, and the Washington base (netted first by any entering loss carryforward, through the same ledger transform as the typed gain), and the result carries it as harvestedGain. The December console has supplied the pair since v113, but this request accepted neither — the plain non-strict schema silently stripped them, so a harvest year priced as its un-harvested self with no error — and the paste path dropped them at every stage: the facts sat in the paste payload's TYPE (they survive its Omit from the engine inputs) but in neither its field list nor its builder, and the parser refused them as unknown fields, so a hand-built paste carrying them was refused outright. The request now accepts both (OPTIONAL, each nullable — BOTH must be present for a harvest to size; either absent or null prices no harvest, exactly as before; a negative pool or a basis percent outside 0–100 fails validation) and maps them verbatim, this response's result schema carries harvestedGain, the paste payload carries both facts (always present, null when unset), and the parser accepts them (a paste written before this contract version carries neither key and loads with them absent — no harvest priced, exactly as before; a present pool must be a valid non-negative dollar figure and a present basis a percent within 0–100, or the whole paste is refused), so the emitted pasteText round-trips the priced harvest. On the Playground form the facts have no dial of their own — they are the December console's facts — so the paste loader holds the pasted pair for the loaded year (held exactly as the pasted spending is held since P-S2, and cleared at the same points: any other load, and reset), and the loaded year prices the same harvest the pasted year priced. Worked example (on the fictional sample household in server/src/sampleHousehold.ts): a 2026 joint year, ages 58 / 56, whose only income is other ordinary income of four times the household's filed ordinary dividends, with the household's sample taxable pool at its sample basis percent entered as the harvest facts. The ordinary taxable income — the income less the $32,200 standard deduction — leaves $51,100 of room under the $98,900 top of the 0% capital-gains band, so the harvest sizes to exactly that room: harvestedGain $51,100, AGI and MAGI $131,100, the harvested gain priced wholly at 0% so the federal tax is the same $5,240 the un-harvested year prices (the income less the standard deduction, $2,480 at 10% and the rest at 12%), and cash in unchanged at the entered income (a harvest sells and repurchases — it brings in no spendable cash). Priced without the facts — the pre-fix API reading of the same request — the year reads AGI $80,000 with no harvest: the whole $51,100 of MAGI the December console prices for the same facts was missing, and the console's own case inputs for that state price the identical $131,100 / $51,100, so the API and the console now agree on the year. Either fact alone prices no harvest, and a pool at a 100% basis prices none (no unrealized gain). THE SPENDING DRAW THROUGH THE SAME PATH (the worked example's other half): the draw has ridden this request since R3-M1 (contract v155) and its engine-level pricing is pinned there; this build pins it through the API path beside the harvest — the same multiple of the filed dividends sent as spendingDraw with no other income prices AGI and cash in at the whole draw and federal tax of $5,240, cash left after tax the draw less that tax, while the same request with the draw key absent — the stripped form the audit priced — reads AGI and cash in of $0; and the draw year carrying the same harvest facts prices the identical harvest (AGI $131,100, cash in the whole draw), the draw and the harvest being independent facts that now travel together. The tax suite's tax-engines-playground-harvest-facts-ps3 fixture pins every figure in this example. PROJECTION TEMPLATE CARRIAGE (P-S8, parity audit, contract v160): the Playground's projection runs from a captured template — a full PlaygroundYearInputs the view stores in the UI-state blob (the playground state's projTemplate, written through setRothUiState) and restores on reload. The stored shape once carried only the base dials, the itemized components, the education students, the inflation rate, and the beneficiary facts, so the facts the capture construction always supplies beyond those — the ACA filing-settlement facts (aptcTaken, acaCoverageReduction, acaEnrollmentPremiumAnnual), the health premiums (healthPremiumAcaAnnual, healthPremiumMedicarePerPerson), the four loss carry-ins, rmdAlreadyReceived, dependentMagiForAca, the cash and Roth funding draws, the yieldReinvested flag, the annual spending, and the gain-harvest pair — were dropped on save and absent after a reload: the same projection repriced differently after a reload, silently, and the view's template-is-current check, which compares the dials against the snapshot through the stored mapping, compared through the same lossy mapping on both sides and could not detect the loss. The stored shape now carries the full input set the projection walk reads; the stored parse reads a blob written in the earlier shape with each added fact at its no-fact value (null for the settlement facts, the premiums, the RMD received, the dependent MAGI, the spending, and the harvest pair; 0 for the carry-ins and the funding draws; false for the reinvested-yield flag — each the pricer's absent reading, so an older stored template still loads and prices exactly as the lossy restore priced it, and reads not-current against dials carrying any of those facts until the panel recaptures); and the is-current check compares through the full mapping. No pricing changed: a template captured and used within one session priced identically before this build — it now prices identically across a reload as well. Worked example (on the fictional sample household in server/src/sampleHousehold.ts): a 2043 joint template (primary 75, spouse 73, both Medicare flags explicitly off against the age rule so the marketplace prices) whose primary pre-tax balance is the filed ordinary dividends × the 24.6 Uniform divisor at 75 — a gross RMD of exactly the filed dividends — with two fifths of that RMD already received and inside other ordinary income, an entering short-term carry-in of three times the year's $10,000 stock-sale gain (half the filed dividends, at the sample 60% basis), advance credit taken of a third of the family benchmark, the couple benchmark as the marketplace premium with a distinct enrollment premium entered below it, the filed dividends as a cash draw and half of it as a Roth draw, the yield reinvested, and the sample annual spending, prices its first walked year at a net RMD of three fifths of the filed dividends, cash in of $165,000, AGI of $129,800, and a net health premium of $13,000 (the marketplace gross less the advance taken — the year's ACA MAGI sits over the cliff, so the settlement repays the whole advance). Restored from the pre-fix stored shape, the same year repriced with the gross RMD, the gain un-netted, no loss allowance, no funding draws, the reinvested yield counted as cash a second time, no health premium, and no spending verdict at all — cash in of $164,500, the near-match a coincidence of offsetting losses, and a different net tax bill. The tax suite's tax-engines-playground-proj-template-reload-ps8 fixture pins every figure in this example, the stored carriage of each added fact, and the lossy counterfactual.";

/* Tax-return actuals (1040 LINES build): the plan record's
   three most-recent-return amounts and their consumers.
   The behaviour this text describes is the shipped behaviour
   (parseRothTaxReturn / taxReturnPrefillDollars /
   impliedYieldPctsFromTaxReturn in taxReturnCore.ts, the
   saveRothInputs writer, and the Playground's prefill) — this
   constant only makes the contract state it, including the
   qualified pricing rule (contract v139, re-audit MUST M-1:
   the return AMOUNTS never enter pricing as amounts;
   pricing reads only the two derived percentages) and its
   two pricing-adjacent roles (contract v136: the blank-yield
   fallback — a blank yield field is filled with the implied
   yield the actuals describe, never with the amounts;
   contract v138: the qualified-share split), plus the
   compare refinement of the fallback (contract v140,
   re-audit SHOULD S-2: each compare scenario's fallback is
   derived from that scenario's own resolved pool), plus
   the negative-actual rejection (contract v146, re-audit
   round 3 NICE-1: a negative stored actual is rejected at
   parse, reported on the taxReturn block, and never
   prefills as a negative dollar). */
export const TAX_RETURN_SEMANTICS =
  "Tax-return actuals (taxReturnInterestCents, taxReturnQualifiedDividendsCents, taxReturnOrdinaryDividendsCents, taxReturnYear): four optional fields on the Roth plan record holding the household's most recent tax return's Form 1040 actuals — taxable interest (line 2b), qualified dividends (line 3a), and ordinary dividends (line 3b) — in integer cents, like the record's other money fields, plus the calendar year of that return (taxReturnYear); null on any field means that line was not entered, and null on the year means the return year was not recorded. They are plan-record only: accepted ONLY by saveRothInputs and returned ONLY by getRothPlanner (its own taxReturn block), exactly like the execution-year, MC-volatility, and gift blocks — they are NOT part of the saved plan inputs, so they never enter a saved scenario and no compute action accepts them. They feed the Playground's income dials two ways. The \"Start from my numbers\" prefill maps them onto its income dials as interest ← line 2b, qualified dividends ← line 3a, and ordinary dividends ← line 3b written as the TOTAL (the 3b total, which includes the 3a qualified part — the prefill writes the total, never the non-qualified remainder; see the playgroundYearSemantics convention for how the pricer splits the pair) — but for a year the saved plan prices, the prefill takes the plan's priced interest and dividends for that year instead (the yield-based estimate), falling back to the return figures only when the plan does not price the chosen year or the chosen year is the return year itself. The \"as filed\" preset loads the return figures into the return year itself, and is named for that year. The dials show the return year so a prior-year actual is never mistaken for the year being priced. The three income dials carry no Form 1040 line in their labels; the line reference lives in each dial's source hint, as a statement of where its figure came from. Each of the three dials remembers the provenance of its current figure (the incomeSources record on the remembered Playground form: the return, with its year; the plan's priced figure for a year; or the user's own typed value). Changing the Playground's Tax year re-derives a return- or plan-sourced dial for the newly chosen year by the same resolution the prefill uses — the return year's own actuals when the chosen year is the return year, else the plan's priced figure for that year when the plan prices it, else the return figures carried forward, with the hint flagging them as carried — and a year change never overwrites a figure the user typed. Provenance is explicit only (re-audit NICE-TO-HAVE N-1): a dial's source is its recorded kind, never inferred from its value — a dial carrying no recorded provenance (a form remembered before provenance existed) is not treated as return-sourced however its value compares to a stored return figure, and a dial recorded as the user's own typed value stays typed, and is never re-derived as return-sourced, even when its value coincidentally equals the stored return figure. Plan pricing never reads the return amounts as amounts: the return amounts never enter pricing as amounts — no priced year is credited the return's dollars as income — and pricing reads only the two derived percentages described below, so funding, compare, the optimizer, and every other pricing path keep modelling interest and dividends from the plan's yield fields (taxableInterestYieldPct / taxableDividendYieldPct) as filled by those derived percentages, not from the stored amounts. Every compute action reaches pricing through resolveArgsBalances, which reads the stored record and threads the derived percentages onto the payload before planInputsFromSaved is called, so a plan CAN price differently with the three fields set than with them blank — through the derived percentages alone (a blank yield with a stored return prices the implied yield income where a blank yield with no stored return prices $0, and the qualified share changes the priced character of the dividend income). The bare planInputsFromSaved conversion itself never reads the return fields — that is a property of that one conversion, which no compute action calls bare — not of the actions. The tax suite's tax-return-pricing-identity fixture pins the action path (resolveArgsBalances' threading): the amounts never enter as amounts, and only the two derived percentages reach pricing. The actuals have exactly two pricing-adjacent roles, both through derived percentages — the amounts themselves never reach pricing in either. The first (contract v136): a blank yield field means no yield was entered, not that the household has no yield income, so where a plan's inputs are assembled for pricing, a blank yield field is filled with the implied yield — the stored actual for that line divided by the plan's resolved taxable pool, rounded to 4 decimal places (the dividend yield from the line 3b total, the interest yield from line 2b) — and the engine prices that yield through the ordinary yield mechanism, as if it had been typed into the yield field. An entered yield always wins over the fallback, including an explicit 0%, which prices $0; and where no actual is stored for a line, a blank yield for that line prices $0 exactly as before. The second (contract v138, audit S-1): the plan engine splits its dividend yield income by the qualified share the stored return implies — the qualified share is line 3a divided by line 3b, as a percentage rounded to 4 decimal places — pricing that share of each year's dividend income as qualified dividends on the gains stack and the rest as non-qualified dividends on the ordinary stack, so the year's dividend total is still counted once. The share applies whether or not a yield was entered (it describes the dividend income's character, not its size); where no stored return figures imply a share — either dividend line unentered, or a $0 total — the engine prices 100% of its dividend income as qualified, exactly as before this build. There is no qualified-share input field: the return-derived share is the default. COMPARE SCENARIOS (contract v140, re-audit SHOULD S-2): in a compare run (runRothCompare, and runRothMonteCarloStats which builds its scenarios the same way), the fallback is derived for each scenario from THAT scenario's own resolved taxable pool — a scenario whose overrides change the taxable balance re-derives its blank yield fields' implied yields from its own pool through the same derivation, so its first priced year models the stored actuals' dollars on its own pool instead of the base plan's percentages applied to a different pool; a scenario that leaves the pool unchanged derives exactly the base plan's percentages and prices bit-identically to it. The base plan's own fallback is unchanged, and the qualified share is never re-derived (it is a ratio of the two dividend lines and depends on no pool). SURFACED AND PASSABLE THREADED FIELDS (re-audit SHOULD S-7): the threaded percentages are now visible and overridable. getRothPlanner's taxReturn block carries the derived percentages beside the amounts — derivedImpliedDividendYieldPct and derivedImpliedInterestYieldPct (the implied yields over the saved record's resolved taxable pool — its explicit taxableCents when entered, otherwise the latest snapshot's Taxable + Cash pool less any exclusion, the same pool resolveArgsBalances derives over) and derivedQualifiedDividendSharePct (line 3a ÷ line 3b) — each null exactly when the derivation yields no estimate for that line. Every compute action's effectiveInputs echo carries the values its run actually priced with, read off the resolved payload and the engine inputs built from it (never recomputed): yieldFallbackDividendPct / yieldFallbackInterestPct (the fallback transients threaded for that run) and qualifiedDividendSharePct (the share transient threaded for that run), plus effectiveDividendYieldPct / effectiveInterestYieldPct / effectiveQualifiedDividendPct (the engine inputs' resolved yields — an entered yield as entered, a blank yield as its threaded fallback; effectiveQualifiedDividendPct null means the engine priced its 100%-qualified default). In runRothCompare each scenario's own effectiveInputs echo carries that scenario's threaded and effective values, re-derived per scenario as above. The three transients are also PASSABLE on every compute action's base payload and in runRothCompare / runRothMonteCarloStats scenario overrides (yieldFallbackDividendPct, yieldFallbackInterestPct, qualifiedDividendSharePct — optional, nullable): a supplied transient is used exactly as supplied and is never overwritten by the record derivation — a supplied fallback fills only a still-blank yield field, exactly as a derived one does, and an entered yield still wins over any fallback — while an omitted or null transient keeps the record-derived threading exactly as before. They remain transient: no writer accepts them and nothing persists them. NEGATIVE ACTUALS (contract v146, re-audit round 3 NICE-1): a Form 1040 income line cannot be negative, so a negative stored actual is rejected at parse — parseRothTaxReturn reads that line as not entered (null), exactly like a line never typed — and it never surfaces as a negative prefill dollar: the line's dial resolves by the same provenance rules as an unentered line (the plan's priced estimate for a year the plan prices, the return's own figures — now blank for that line — for the return year or a carried year), and the two derived percentages treat the line as unentered, as they already did for a negative. The rejection is reported, never silent: getRothPlanner's taxReturn block carries rejectedNegativeActuals — one entry per rejected line, naming the line (interest, qualifiedDividends, ordinaryDividends) and its stored negative cents — so the user can see which figure was set aside and what it said. A $0 actual is a real entered figure and is never rejected.";

/* Year-capture (build v37): the eight Roth compute actions
   capture the calendar year ONCE at the top of each invocation
   and thread that single value through every pricing and
   response-echo construction in the call — planInputsFromSaved,
   runRothCompare / runRothMonteCarloStats startYear, the
   per-scenario sleeve echoes, and computeEffectiveInputs. The
   behaviour this text describes is the shipped behaviour
   (actions.ts handlers) — this constant only makes the
   contract state it. A call that does not span a calendar-year
   boundary prices bit-identically to before; a call spanning
   Dec 31 midnight now prices and describes with ONE startYear
   instead of potentially two. */
export const YEAR_CAPTURE_SEMANTICS =
  "Year capture (Roth compute actions): each invocation of runRothOptimizer, runRothCompare, runRothMonteCarloCheck, runRothMonteCarloStats, runWorkYearsCompare, runRothGiftCompare, runPlanYearDetail, and runRothFunding captures the current calendar year exactly once, at the top of the invocation, and uses that single captured value as the startYear for every plan construction, pricing call, and effectiveInputs / scenario echo in that invocation. No Roth compute action re-reads the calendar year mid-invocation, so a call spanning a calendar-year boundary (Dec 31 midnight) prices and describes with the same startYear throughout. Calls that do not span a boundary price bit-identically to before this convention. Non-Roth actions keep their own current-month / current-year logic and are not covered by this convention. Clock basis (contract v60): the priced plan-year actions — runRothOptimizer, runRothCompare, runRothMonteCarloCheck, runRothMonteCarloStats, and runWorkYearsCompare — and the December console's default year read the year in UTC, so the same instant prices the same starting year on the server and in a browser in any timezone; runRothGiftCompare, runPlanYearDetail, and runRothFunding keep the executing runtime's local year, as do all user-local calendar displays and defaults (dashboard months, effectiveFrom defaults, seed windows).";

/* Guardrails semantics (Prompt 13 fix, build v40): the
   Retirement engines' guardrails rail rule, its numerical
   tolerance, and the max-spending solver's inclusive
   endpoint. The behaviour this text describes is the shipped
   behaviour (guardrailsAdjustedSpending and
   solveGuardrailsScan in retirementEngines.ts) — this
   constant only makes the contract state it, including the
   tolerance value and its rationale. */
export const GUARDRAILS_SEMANTICS =
  "Guardrails strategy (Retirement engines): each retired year, before withdrawing, the current withdrawal rate (current spending ÷ current balance) is compared with the rails set from the initial withdrawal rate at retirement (the base spending ÷ the portfolio at that moment): spending is cut by guardrailsAdjustmentPct % only when the current rate is strictly above guardrailsCutPct % of the initial rate, and raised by the same % only when it is strictly below guardrailsRaisePct % of the initial rate — a rate exactly AT a rail fires neither adjustment; at most one adjustment fires per year and the adjusted level carries into following years (adjustments compound, never reset). NUMERICAL TOLERANCE: the rail comparisons carry a relative tolerance of 1e-9 (GUARDRAILS_RATE_REL_TOLERANCE in retirementEngines.ts): a rate within 1e-9 (relative) of a rail is treated as AT the rail. Rationale: the rails are computed as (cutPct / 100) × initialRate in IEEE-754 floating point, and at exact mathematical equality that product can land about one ulp on the wrong side of the current rate — (120 / 100) × (200000 / 1200000) evaluates to 0.19999999999999998, below the exactly-equal current rate 0.2, and (80 / 100) × 0.2 evaluates to 0.16000000000000003, above the exactly-equal 0.16 — so a raw comparison fired a 10% adjustment the strict rule forbids. The representation error in these products is at most a few ulps (~1e-15 relative); the 1e-9 tolerance is roughly a million times that error, yet far smaller than any economically distinguishable rate difference, so every rate past a rail by more than the tolerance fires exactly as before. Both year loops (simulateDetailed and runNeverRunsOut) apply the SAME comparison through one shared helper, so the simulator and the max-spending solver cannot disagree at a rail. MAX-SPENDING SOLVER ENDPOINT: the guardrails max-spending scan is INCLUSIVE of its proven ceiling — the $100 step at exactly the best run's balance at retirement plus the eventual extra income is scanned like every other step; steps above that ceiling cannot succeed for any run (their first-year net withdrawal exceeds every run's retirement balance), while the step at the ceiling can succeed because an exactly funded withdrawal is not short under the never-runs-out predicate. Feasibility of every scanned step, the endpoint included, is decided by runNeverRunsOut.";

/* Spending-adequacy semantics (Engine Review 1, E1-S1): the
   optional minimum-annual-spending floor and the adequacy rate
   it produces, and how the two Retirement success rates differ.
   The behaviour this text describes is the shipped behaviour
   (spendingAdequacyRate, runHistorical, runMonteCarlo in
   retirementEngines.ts, and the minimumAnnualSpendingCents
   field on the Retirement saved inputs) — this constant only
   makes the contract state it. */
export const SPENDING_ADEQUACY_SEMANTICS =
  "Spending adequacy (Retirement engines, Engine Review 1): an optional minimumAnnualSpendingCents floor (integer cents per year; null / absent = no floor) turns on a second success rate beside the funding rate. spendingAdequacySuccessRate is the share of runs in which EVERY retired year's GROSS spending met or beat the floor — gross, before the extra-income offset, not what was received or the net withdrawal. It answers a different question from neverOutSuccessRate (funding: every retired year's withdrawal fully funded by the balance on hand): a percent-of-portfolio plan can fund every year at 100% while its spending collapses far below the floor (the sample-household percent case reads 100% funding beside 6.6% adequacy at a $150,000/yr floor), and a constant-strategy plan reads adequacy 100% whenever the floor is at or below its spending input — its gross never varies — even in runs where withdrawals went unfunded (the sample constant case reads 100% adequacy beside 42.6% funding). Neither rate alone states the plan; a high funding-success rate is NOT proof the household can maintain its desired spending, and a high adequacy rate is NOT proof every withdrawal was funded. Read the two rates together, with the floor they were measured against (minimumAnnualSpendingCents, echoed beside the rate; null means no floor was set). The floor changes no priced figure — it only adds the rate. PRE-RETIREMENT INCOME (E1-S2, intentional limitation, retained): a fixed income stream starting before the retirement age is NOT accumulated into the portfolio in the pre-retirement years — this simulation prices no pre-retirement spending, salary, or tax, so banking the gross benefit would fabricate savings; a stream starting at retirement prices identically to the same stream starting before it, and a stream starting after the end age never pays within the plan. Benefits already being collected in work years belong on the Roth view's Work-years tab (server/src/workYears.ts), which deposits the benefit, prices §86 tax on it, and lands the cash surplus in Taxable.";
export const UNITS_SEMANTICS =
  "Money fields whose names end in Cents are integer cents (e.g. pretaxCents, netCostCents). Optimizer-family responses (runRothOptimizer, runRothMonteCarloCheck, runWorkYearsCompare, runRothGiftCompare) and the Playground / plan-year responses (runPlaygroundYear, runPlanYearDetail) report money in DOLLARS, as the tax engine computes it. runRothCompare and runRothMonteCarloStats are the exceptions among the pricing actions: their per-scenario figures are integer cents, as their *Cents names say. Each action's own schema is authoritative where a name is ambiguous. Compute effectiveInputs echoes also carry spendFromCashSleeveCents (integer cents) — the engine's effective starting spend-from-cash sleeve the run priced with, a resolved value, never a saved field: with basis tiers it is the first 100%-basis tier's balance; in the single pool it is the threaded sleeve size capped at the pool; and it is $0 whenever spendFromCashPct is blank or 0. Fields ending in Pct are percentage points (5.75 means 5.75%, not 0.0575). Ages are whole years of age; fields ending in Year are calendar years; household sizes are person counts.";

/* A-11: the writers/readers rule, extended with the
   validation-error shape (the pre-existing text moves here
   verbatim from the describeApi handler). The specimen is
   the refresh's N-2 observation: getRetirementBaselineResults
   called with {} returns the raw zod issue array. */
export const WRITERS_READERS_RULE =
  "Writers strict, readers lenient: the writer actions (saveRothInputs, saveRothScenario) persist complete records and require every field of the record they save — saveRothInputs additionally requires its baseRevision CAS base on every call — while the read-only compute actions accept a payload that omits the draw-order switch fields (drawOrderSwitchAge, drawOrderAfter) — an omitted switch field prices exactly as null (no switch) — the ceilings key acaCliffCapFamilyOnly, which prices exactly as false, or hsaOwner, which prices exactly as null (owner not established). Separately, by explicit approval, the eight compute actions (runRothOptimizer, runRothCompare, runPlanYearDetail, runRothFunding, runRothMonteCarloCheck, runRothMonteCarloStats, runWorkYearsCompare, runRothGiftCompare) reject unknown request keys — at the top level, inside ceilings objects, inside runRothCompare and runRothMonteCarloStats scenario items and their overrides, and inside runRothMonteCarloCheck's winner/doNothing objects — so a misspelled key fails validation instead of silently pricing without it. All other actions strip unknown keys as zod objects do by default. Validation failures return every issue at once, as an array of issue objects in the validator's raw shape — each issue carries path, code, expected, and message fields (for example, calling getRetirementBaselineResults with {} returns issues reporting 'expected number, received undefined' for the missing keys). A field whose schema is nullable accepts an explicit null: that same 'received undefined' message on a nullable field means the key itself is required — pass null, not 0, for a blank.";

/* A-6: ceilings replacement, stated once and appended to
   both runRothCompare's and runRothMonteCarloStats'
   purposes (the audit's drafted sentence). */
export const CEILINGS_REPLACEMENT_SENTENCE =
  "A scenario's ceilings object replaces the base ceilings wholesale — it does not merge; inside it, acaCliffCapFamilyOnly may be omitted and prices as false.";

/* A-10: the fetch→save flattening map, appended to
   saveRothInputs' purpose (verified against the action's
   request composition: rothInputFields + execution fields +
   mcCheck field + gift fields + tax-return fields +
   baseRevision, all top level; getRothPlanner returns those
   as the saved / execution / mcCheck / gift / taxReturn
   blocks plus the top-level revision). */
export const SAVE_FLATTENING_SENTENCE =
  "The request is getRothPlanner's response flattened: the saved block's fields, then the execution, gift, and tax-return blocks' fields, all at top level; mcCheck.mcVolatilityPct is sent as mcVolatilityPct; the record's revision is sent as baseRevision. baseRevision is REQUIRED on every saveRothInputs call: a call that omits it, or whose base no longer matches the stored revision, is refused with the current record (the conflict response) and writes nothing — there is no unchecked save path; the first-ever record is created with baseRevision 0.";

/* A-12(a): the near-name distinction, appended to
   saveRothInputs' purpose. Both are persisted field names,
   so prose is the fix — a rename would be a migration. */
export const CONVERTED_ALREADY_DISTINCTION_SENTENCE =
  "convertedAlreadyCents seeds the plan's first year; executionAlreadyConvertedCents is the This Year block's year-to-date figure for the current execution year — different fields, never copied from each other.";

/* A-2: the compare echo's balance resolution. A scenario's
   merged saved shape carries an override's explicit null
   verbatim, and parseRothInputs echoes it raw — but at the
   override layer null is an affirmative $0 instruction, so
   the echo must show the value that PRICED (0), exactly as
   base-layer nulls echo their snapshot-resolved values.
   Applied to the parsed echo with the merged shape beside
   it: an override null resolves to 0; a merged number the
   parse somehow left blank is restored; anything else is
   untouched. Pricing never reads the echo, so no priced
   figure can move. */
export const ROTH_BALANCE_KEYS = [
  "pretaxCents",
  "pretaxSpouseCents",
  "rothCents",
  "taxableCents",
  "hsaCents",
] as const;
export function withResolvedOverrideBalances<T extends object>(
  parsed: T,
  merged: Partial<
    Record<(typeof ROTH_BALANCE_KEYS)[number], number | null | undefined>
  >,
): T {
  const out: Record<string, unknown> = {
    ...(parsed as Record<string, unknown>),
  };
  for (const k of ROTH_BALANCE_KEYS) {
    if (merged[k] === null) out[k] = 0;
    else if (out[k] == null && typeof merged[k] === "number") out[k] = merged[k];
  }
  return out as T;
}

/* A-5(b): ONE worked runRothCompare example, published by
   describeApi. The base is the seeded fresh-user plan shape
   (seedRothInputs) with EXPLICIT balances, so the request is
   complete and self-contained — it prices identically on any
   install, with no snapshot involved. The response figures
   are the engine's actual output for this exact request at
   start year 2026, pinned by the api-compare-example-executes
   fixture, which re-executes the request against
   runRothCompare on every suite run: if the engine's pricing
   ever moves them, the fixture fails and the example is
   re-derived, so the published example can never rot. The
   live action prices with the current calendar year as its
   start year, so a live call in a later year can differ
   where a year boundary moves a figure. */
const ROTH_COMPARE_EXAMPLE_BASE = {
  ...seedRothInputs({
    annualSpendingCents: 15000000,
    retirementAge: 57,
    expectedReturnPct: 5.75,
  }),
  pretaxCents: 180000000,
  pretaxSpouseCents: 15000000,
  rothCents: 55000000,
  taxableCents: 230000000,
  hsaCents: 11000000,
};
export const ROTH_COMPARE_EXAMPLE = {
  action: "runRothCompare",
  note: "A complete, valid runRothCompare request and the response it prices. The base plan is the seeded fresh-user plan shape with explicit balances (a saved record's balances are usually null, which follows the Net Worth snapshot instead). Response figures are the engine's output for this exact request at start year 2026, re-verified by the accuracy fixtures on every run. Each scenario also carries federalTaxCents / stateTaxCents (the lifetime federal / state split of totalTaxCents, build v51 — both scenarios here price at a 0% state rate, so the split is all federal) and a years array of per-year tax readouts (build v51); the years arrays are omitted from this published example for size. The response also carries replayPayload (the complete record of what the run priced from — base, scenarios, baseline, start year, tax-return actuals, provenance stamps, and per-scenario effective inputs; see the replay-payload semantics), likewise omitted from this published example for size. Each scenario also carries its integrity verdict (Engine Review C9, Build 3 — both scenarios valid here), and the response crowns the two objective winners (both 'Seeded plan as-is' here — the two scenarios tie exactly on net cost, so the cost winner is the one with the higher ending wealth) with winnerQualified true and no excluded invalid winner.",
  request: {
    ...ROTH_COMPARE_EXAMPLE_BASE,
    baselineName: "Seeded plan as-is",
    scenarios: [
      { name: "Seeded plan as-is", overrides: {} },
      { name: "Retire at 56", overrides: { retirementAge: 56 } },
    ],
  },
  response: {
    ok: true,
    baselineName: "Seeded plan as-is",
    // Engine Review C9, Build 3 (W4-GAP-1): the crowned winners
    // — the two scenarios tie exactly on net cost
    // (185,572,292 cents each), so the cost winner is the one
    // with the higher ending wealth; both scenarios are valid,
    // so the crown is qualified and nothing is excluded.
    winnerByNetCost: "Seeded plan as-is",
    winnerByEndingWealth: "Seeded plan as-is",
    winnerQualified: true,
    excludedInvalidWinner: null,
    winnersDiffer: false,
    scenarios: [
      {
        name: "Seeded plan as-is",
        strategyDescription:
          "Retire at 57 · Fill to the top of the 12% bracket · Convert ages 57–74 · Draw order Taxable → Pre-tax → Roth",
        netCostCents: 185572292,
        totalTaxCents: 103290192,
        federalTaxCents: 103290192,
        stateTaxCents: 0,
        penaltyCents: 0,
        irmaaCents: 5258400,
        acaCreditCents: 0,
        // Engine Review 6: no premium year lacks a lookback
        // (the march prices every lookback year itself) and
        // no ACA year falls under 100% FPL on this plan.
        irmaaLookbackMissingYears: [],
        acaBelow100FplYears: [],
        // Engine Review C9, Build 5 NICEs: no cliff-capped
        // year on this plan (both scenarios fill the 12%
        // bracket with the cliff cap off), so the cap is
        // never inoperative.
        cliffCapInoperativeYears: [],
        // Engine Review C9, Build 1: no pre-59½ pre-tax
        // spending draw is priced on this plan (the default
        // draw order spends Taxable first), so no year prices
        // a draw on unanswered eligibility.
        earlyWithdrawalUnknownYears: [],
        // Engine Review C9, Build 2 (W3): no Roth draw is
        // priced on this plan (the default draw order spends
        // Taxable first and the balances never exhaust it),
        // so no year prices a draw on unentered Roth basis.
        // Engine Review C9, Build 3 (W4-GAP-1): the E4 verdict
        // on this scenario's own priced march — valid, no unpaid
        // tax, no unfunded spending, no unresolved settlement.
        // The 21 ceiling-breached years are all breached at
        // conversion $0 (the draws alone breach), which is not
        // an invalidity.
        integrity: {
          status: "valid",
          nonConvergedYears: 0,
          nonConvergedYearList: [],
          maxMismatchGainsCents: 0,
          maxMismatchPretaxCents: 0,
          maxMismatchAcaCreditCents: 0,
          maxMismatchRothCents: 0,
          maxMismatchHsaCents: 0,
          maxHarvestTaxResidualCents: 0,
          ceilingBreachedYears: 21,
          ceilingBreachedAtZeroConversionYears: 21,
          unpaidTaxTotal: 0,
          spendShortfallTotal: 0,
          reasons: [],
        },
        educationRefundableCents: 0,
        terminalCents: 77023700,
        ssCollectedCents: 139200000,
        unpaidTaxCents: 0,
        endingPretaxCents: 320932082,
        endingRothCents: 1968152712,
        endingTaxableCents: 1576124235,
        endingHsaCents: 136147480,
        endingAfterTaxWealthCents: 3924332810,
        deltaNetCostCents: 0,
        deltaAcaCreditCents: 0,
        deltaEducationRefundableCents: 0,
      },
      {
        name: "Retire at 56",
        strategyDescription:
          "Retire at 56 · Fill to the top of the 12% bracket · Convert ages 57–74 · Draw order Taxable → Pre-tax → Roth",
        netCostCents: 185572292,
        totalTaxCents: 103290192,
        federalTaxCents: 103290192,
        stateTaxCents: 0,
        penaltyCents: 0,
        irmaaCents: 5258400,
        acaCreditCents: 0,
        // Engine Review 6: no premium year lacks a lookback
        // (the march prices every lookback year itself) and
        // no ACA year falls under 100% FPL on this plan.
        irmaaLookbackMissingYears: [],
        acaBelow100FplYears: [],
        // Engine Review C9, Build 5 NICEs: no cliff-capped
        // year on this plan (both scenarios fill the 12%
        // bracket with the cliff cap off), so the cap is
        // never inoperative.
        cliffCapInoperativeYears: [],
        // Engine Review C9, Build 1: as above — no pre-59½
        // pre-tax spending draw, so no unknown-eligibility year.
        earlyWithdrawalUnknownYears: [],
        // Engine Review C9, Build 2 (W3): as above — no Roth
        // draw, so no unknown-basis year.
        // Engine Review C9, Build 3 (W4-GAP-1): the E4 verdict
        // on this scenario's own priced march — valid, no unpaid
        // tax, no unfunded spending, no unresolved settlement.
        // The 21 ceiling-breached years are all breached at
        // conversion $0 (the draws alone breach), which is not
        // an invalidity.
        integrity: {
          status: "valid",
          nonConvergedYears: 0,
          nonConvergedYearList: [],
          maxMismatchGainsCents: 0,
          maxMismatchPretaxCents: 0,
          maxMismatchAcaCreditCents: 0,
          maxMismatchRothCents: 0,
          maxMismatchHsaCents: 0,
          maxHarvestTaxResidualCents: 0,
          ceilingBreachedYears: 21,
          ceilingBreachedAtZeroConversionYears: 21,
          unpaidTaxTotal: 0,
          spendShortfallTotal: 0,
          reasons: [],
        },
        educationRefundableCents: 0,
        terminalCents: 77023700,
        ssCollectedCents: 139200000,
        unpaidTaxCents: 0,
        endingPretaxCents: 320932082,
        endingRothCents: 1968152712,
        endingTaxableCents: 1435743892,
        endingHsaCents: 136147480,
        endingAfterTaxWealthCents: 3783952466,
        deltaNetCostCents: 0,
        deltaAcaCreditCents: 0,
        deltaEducationRefundableCents: 0,
      },
    ],
  },
};
