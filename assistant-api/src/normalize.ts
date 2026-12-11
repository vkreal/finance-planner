// normalize.ts — validation + dollars→cents conversion + defaults +
// missing-input detection for the stateless AI Retirement API adapter
// ("assistant-api").
//
// Pipeline:
//   1. Zod safeParse (schema.ts). A "required" failure on one of the
//      six essential keys maps to `missing_input` (with plain-language
//      questions); any other zod failure maps to `invalid_input`.
//      Error summaries name FIELDS ONLY — raw input values are never
//      echoed in an error, a log line, or a detail.
//   2. Cross-field missing checks (spouseAge for mfj; Social Security
//      start ages when an amount > 0 is given) → `missing_input`.
//   3. Cross-field guards (retirementAge / endAge ordering) →
//      `invalid_input`.
//   4. Resolve every default and build the NormalizedScenario.
//
// Every resolved field appends exactly one Assumption entry recording
// its provenance: "user" (caller supplied it), "assumption" (adapter
// convention), or "engine_constant" (a constant from the repo's
// engines, verified against the tree copy — see the notes). The adapter
// echoes user-supplied values in `effectiveInputs` and passes
// `assumptions` through; a field with no default applied is still
// recorded with provenance "user" so provenance never has to be
// inferred from absence.
//
// Engine facts used here (verified in the 2026-11-14 tree copy;
// CURRENT_LAW is imported — the newest published law row from taxLaw.ts,
// which has zero imports of its own — and so are the strategy-knob
// defaults from retirementEngines.ts (a pure module importing only
// its static historical-returns table); everything else is a local
// mirror):
// - server/src/retirementEngines.ts: STOCKS_PCT_DEFAULT = 95,
//   EXPECTED_RETURN_DEFAULT = 5 (flat factory default, used here
//   for an omitted expected return — see the expected-return rule
//   below), RETIREMENT_AGE_DEFAULT = 57,
//   MONTE_CARLO_TAB_SEED_DEFAULT = 12345, MONTE_CARLO_TAB_RUNS = 1000,
//   blendedExpected(s) = s/100*7 + (1-s/100)*2,
//   blendedVol(s) = s/100*18 + (1-s/100)*6,
//   end-age fallback `raw.endAge ?? 95`, guardrails defaults 120/80/10,
//   phased defaults 75/1.
// - server/src/taxLaw.ts: TAX_LAW_YEARS = [2025, 2026, 2027].
// - server/src/taxEngine.ts: untracked / new taxable money lands at
//   100% basis (blank-basis path — no gains on draws).

import { RetirementQuestionInputs } from "./schema.js";
import { FIELD_ORDER } from "./types.js";
import {
  EXPECTED_RETURN_DEFAULT,
  GUARDRAILS_ADJUSTMENT_DEFAULT,
  GUARDRAILS_CUT_DEFAULT,
  GUARDRAILS_RAISE_DEFAULT,
  PHASE_DECLINE_PCT_DEFAULT,
  PHASE_START_AGE_DEFAULT,
} from "../../server/src/retirementEngines";
import { CURRENT_LAW } from "../../server/src/taxLaw";
import {
  ADAPTER_VERSION,
  API_CONTRACT_VERSION_REPORTED,
  type AdapterError,
  type Assumption,
  type FilingStatus,
  type Provenance,
  type ResidenceState,
  type SpendingStrategy,
} from "./types.js";

/** Frozen normalized-scenario shape: everything downstream of the
 *  adapter consumes this, in cents where the engine prices in cents
 *  and in dollars where the caller thinks in dollars. */
export interface NormalizedScenario {
  portfolioCents: number; // pretax+taxable+roth+hsa, cents (simulation pool)
  annualSpendingCents: number; // Math.round(monthlySpending*12*100)
  // Optional minimum-annual-spending floor, cents/yr (E1-S1).
  // Null = no floor (omitted), and the adequacy rate is null.
  minimumAnnualSpendingCents: number | null;
  currentAge: number;
  retirementAge: number;
  endAge: number;
  birthYearPrimary: number;
  birthYearSpouse: number | null;
  filingStatus: "mfj" | "single" | "hoh";
  householdSize: number;
  stocksPct: number;
  expectedReturnPct: number;
  volatilityPct: number;
  strategy: "constant" | "guardrails" | "phased" | "percent";
  ssPrimaryAnnual: number;
  ssPrimaryStartAge: number | null;
  ssSpouseAnnual: number;
  ssSpouseStartAge: number | null;
  // First-RMD deferral election, per owner (Engine Review 5,
  // E5-S2). Null = omitted → the immediate-payment default.
  firstRmdDeferralPrimary: boolean | null;
  firstRmdDeferralSpouse: boolean | null;
  // Survivor scenario (Engine Review 5, E5-S1). Enabled only
  // when the caller turns it on with a death year; survivorWho
  // defaults to "primary"; survivorClaimAge null = the
  // simplified max-of-two-benefits rule.
  survivorEnabled: boolean;
  survivorWho: "primary" | "spouse";
  survivorDeathYear: number | null;
  survivorClaimAge: number | null;
  // HSA owner (S-4): null = not established (the legacy
  // primary/survivor age gate).
  hsaOwner: "primary" | "spouse" | null;
  pretaxDollars: number;
  taxableDollars: number;
  rothDollars: number;
  // Roth composition (Engine Review C9, Build 2 — W3;
  // primary owner only — the adapter models a single Roth
  // pool with no per-owner split, so the spouse's
  // composition is not representable here): null = not
  // entered. The split divides rothDollars (IRA = entered
  // rothIra, else the total less the employer share;
  // employer = entered rothEmployer, else $0). An entered
  // empty lot list is a real answer (no prior conversions).
  rothIraDollars: number | null;
  rothEmployerDollars: number | null;
  rothContributionBasisDollars: number | null;
  rothConversionLots:
    | { year: number; taxableAmount: number; nontaxableAmount: number }[]
    | null;
  firstRothYear: number | null;
  firstDesignatedRothYear: number | null;
  hsaDollars: number;
  taxableBasisPct: number;
  taxableBasisBlank: boolean;
  taxableDividendYieldPct: number | null;
  taxableInterestYieldPct: number | null;
  otherOrdinaryAnnual: number;
  taxExemptInterestAnnual: number;
  acaBenchmarkCouple: number | null;
  acaBenchmarkSingle: number | null;
  acaBenchmarkFamily: number | null;
  // Prior-year filed returns for the IRMAA two-year lookback
  // (Engine Review 6, E6-S1; annual dollars, null = none
  // supplied). Deduplicated by tax year (last entry wins),
  // in ascending year order. The adapter maps these to the
  // engine's irmaaLookbackSeed (compare base, cents) and to
  // buildRothPlanInputs (work-years leg, dollars); the
  // work-years roll merges them UNDER its own priced lines.
  priorYearMagi:
    | { taxYear: number; magi: number; filingStatus: "mfj" | "single" | "hoh" }[]
    | null;
  // Health premiums (Review 3 R3-S1; annual dollars, null = not
  // provided). spendingIncludesHealthPremiums is null when the
  // caller did not declare a convention (only required — and only
  // meaningful — when a premium field is given). premiumsCharged
  // is true exactly when the engine's v208 term is wired (a
  // premium was given AND the caller declared spending excludes
  // premiums); premiumsInSpending is true exactly when a premium
  // was given AND the caller declared it is already inside
  // monthlySpending (then the amounts are recorded but never
  // wired, so they cannot be charged twice).
  healthPremiumAcaHousehold: number | null;
  healthPremiumAcaSingle: number | null;
  healthPremiumMedicarePerPerson: number | null;
  spendingIncludesHealthPremiums: boolean | null;
  premiumsCharged: boolean;
  premiumsInSpending: boolean;
  stateRatePct: number;
  residenceState: "WA" | "other";
  stateLabel: string | null;
  taxYear: number;
  startYear: number;
  salaryAnnual: number | null;
  employer401kAnnual: number;
  employerHsaAnnual: number;
  // Engine Review 7 (E7-S1/E7-S2): the explicit work-years
  // HSA inputs and the prior-year wage input. Null = omitted
  // — the engine falls back as documented on each field and
  // records the fallback as an assumption. medicareAgePrimary
  // null = not enrolled during the work years.
  // Null is NOT age 65: eligibility is not enrollment, and the
  // engine keeps HSA contributions going while it is null.
  hsaCoverage: "self-only" | "family" | "none" | null;
  hsaEligible: boolean | null;
  medicareAgePrimary: number | null;
  priorYearWagesAnnual: number | null;
  inflationPct: number; // 0 — all figures in today's dollars (assumption, documented)
  singleYear: {
    interest: number;
    ordinaryDividends: number;
    qualifiedDividends: number;
    conversion: number;
    spendingDraw: number;
    cashDraw: number;
    rothDraw: number;
    // Roth composition (Engine Review C9, Build 2 — W3):
    // the scenario's own composition, carried into the
    // single-year pricer so a rothDraw prices on the same
    // facts as the plan march (null = not entered — the
    // draw prices under the assumed-qualified default with
    // the flag set).
    rothBalance: number | null;
    rothIraBalance: number | null;
    rothEmployerBalance: number | null;
    rothContributionBasis: number | null;
    rothConversionLots:
      | { year: number; taxableAmount: number; nontaxableAmount: number }[]
      | null;
    firstRothYear: number | null;
    firstDesignatedRothYear: number | null;
    // R6-S1/R6-S2: null = omitted (never a defaulted 0), so the
    // adapter can tell "not entered" from an explicit $0 / false.
    // stockSold/stockBasis price only when a sale is entered;
    // pretaxPriorYearEnd* are prior-Dec-31 balances (null = no
    // RMD from that balance); rmdAlreadyReceived null = $0;
    // primarySoleBeneficiaryOfSpouse null = not established.
    // E5-S2: firstRmdDeferral* null = no election (immediate
    // payment); firstRmdDeferredCarry* null = no carry ($0).
    stockSold: number | null;
    stockBasis: number | null;
    pretaxPriorYearEnd: number | null;
    pretaxSpousePriorYearEnd: number | null;
    rmdAlreadyReceived: number | null;
    primarySoleBeneficiaryOfSpouse: boolean | null;
    firstRmdDeferralPrimary: boolean | null;
    firstRmdDeferralSpouse: boolean | null;
    firstRmdDeferredCarryPrimary: number | null;
    firstRmdDeferredCarrySpouse: number | null;
  };
  mcSeed: number;
  mcRuns: number;
  compareAges: number[];
  /** Caller-supplied input keys, in FIELD_ORDER (Review 8 S1).
   *  Zod omits absent optional keys from parsed.data, so this is
   *  exactly "caller supplied it" — not "omitted, defaulted".
   *  The adapter reads it to tell a supplied-but-unpriced field
   *  (reported in ignoredInputFields) from an omitted one (never
   *  reported). Required essentials are in here too; the adapter
   *  never reports those as ignored. */
  suppliedFields: string[];
  comparisonScope: "limited" | "full";
  assumptions: Assumption[];
  warnings: string[];
}

/** Keys whose omission is a `missing_input` error, not a validation
 *  error. An explicit 0 counts as present. */
const ESSENTIAL_KEYS = [
  "pretax",
  "taxable",
  "roth",
  "hsa",
  "monthlySpending",
  "currentAge",
] as const;

/**
 * Plain-language questions for every field a `missing_input` error can
 * name, phrased so the AI can ask the user directly. Wordings are the
 * frozen contract wordings — do not rephrase.
 */
export const MISSING_INPUT_QUESTIONS: Record<string, string> = {
  pretax:
    "How much do you have in pre-tax retirement accounts, like a 401(k) or IRA?",
  taxable: "How much do you have in taxable brokerage accounts?",
  roth: "How much do you have in Roth accounts?",
  hsa: "How much do you have in your HSA?",
  monthlySpending: "How much do you spend in a typical month?",
  currentAge: "How old are you?",
  spouseAge: "How old is your spouse?",
  socialSecurityStartAge:
    "At what age do you plan to start collecting Social Security?",
  spouseSocialSecurityStartAge:
    "At what age does your spouse plan to start collecting Social Security?",
  spendingIncludesHealthPremiums:
    "Does your monthly spending already include health insurance premiums?",
  survivorDeathYear:
    "In what calendar year does the spouse who dies pass away?",
};

/** One `{ field, question }` entry per missing field, in field order. */
export function questionsForFields(
  fields: string[],
): Array<{ field: string; question: string }> {
  return fields.map((field) => ({
    field,
    question:
      MISSING_INPUT_QUESTIONS[field] ?? `Please provide ${field}.`,
  }));
}

/** Convert dollars to integer cents. Rejects non-finite input.
 * (Engine Review C6, C6-S2): also rejects any amount whose
 * cents are not a safe integer — the same guard as the
 * adapter's twin, so the two converters can never disagree
 * about an amount (dollarsToCents(90071992547409.93) is one
 * cent off exact). Every schema-valid input converts exactly,
 * so no valid figure changes. */
export function dollarsToCents(dollars: number): number {
  if (!Number.isFinite(dollars)) {
    throw new Error("dollarsToCents: non-finite dollar amount");
  }
  const cents = Math.round(dollars * 100);
  if (!Number.isSafeInteger(cents)) {
    throw new Error(
      "dollarsToCents: amount cannot be represented exactly in integer cents",
    );
  }
  return cents;
}

/**
 * Local mirror of the engine's blendedExpected(stocksPct) in
 * server/src/retirementEngines.ts: stocks% × 7% + bonds% × 2%.
 * Kept (and parity-tested against the engine) for reference, but
 * NOT the default for an omitted expected return: the app's
 * factory default is the flat EXPECTED_RETURN_DEFAULT (5%),
 * which replaced the more optimistic blend in build v132, so a
 * missing return resolves to that constant, not to this blend.
 */
export function blendedExpectedPct(stocksPct: number): number {
  return (stocksPct / 100) * 7 + (1 - stocksPct / 100) * 2;
}

/**
 * Local mirror of the engine's blendedVol(stocksPct) in
 * server/src/retirementEngines.ts: stocks% × 18% + bonds% × 6%.
 */
export function blendedVolPct(stocksPct: number): number {
  return (stocksPct / 100) * 18 + (1 - stocksPct / 100) * 6;
}

/** Latest published tax-law year, from the engine's CURRENT_LAW row. */
export function latestTaxLawYear(): number {
  return CURRENT_LAW.year;
}

function missingInputError(missing: string[]): AdapterError {
  return {
    ok: false,
    source: "finance-planner-engine",
    adapterVersion: ADAPTER_VERSION,
    apiContractVersion: API_CONTRACT_VERSION_REPORTED,
    error: {
      code: "missing_input",
      message: `Missing required input: ${missing.join(", ")}.`,
      missing,
      questions: questionsForFields(missing),
    },
  };
}

function invalidInputError(message: string, details: unknown): AdapterError {
  return {
    ok: false,
    source: "finance-planner-engine",
    adapterVersion: ADAPTER_VERSION,
    apiContractVersion: API_CONTRACT_VERSION_REPORTED,
    error: {
      code: "invalid_input",
      message,
      details,
    },
  };
}

/** Name a received value the way zod's English messages do
 *  ("string", "number", "boolean", "null", "undefined", "array",
 *  "object", "nan", "date", ...). Used to rebuild detail messages
 *  without relying on zod's locale strings, which the standalone
 *  bundle drops (see the Step 1 note). */
function receivedName(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number")
    return Number.isNaN(value) ? "nan" : "number";
  if (value instanceof Date) return "date";
  return typeof value; // string, boolean, bigint, symbol, function, object
}

/** Read the caller's value at a zod issue path. */
function valueAtPath(raw: unknown, path: readonly PropertyKey[]): unknown {
  let cur: unknown = raw;
  for (const seg of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    // Symbol segments cannot occur in this schema's paths (only
    // strings/numbers); a symbol means "not found", not a crash.
    if (typeof seg === "symbol") return undefined;
    cur = (cur as Record<string | number, unknown>)[seg];
  }
  return cur;
}

/**
 * Rebuild a zod issue's detail message from its STRUCTURED fields
 * instead of `issue.message`. Zod builds its English messages from
 * the locale, and the standalone bundle drops the locale (bun
 * tree-shakes the side-effect locale registration), so in the bundle
 * every locale-dependent message degrades to the bare "Invalid
 * input" — the detail loses the expected/received reason and
 * bundle-vs-server envelopes diverge. The formats below reproduce
 * zod v4's English wordings exactly for the codes this schema can
 * produce (verified empirically against the unbundled leg);
 * anything else keeps `issue.message` — custom refine messages are
 * literal strings in the source, so they survive bundling unchanged.
 */
function detailMessage(
  issue: {
    code: string;
    message: string;
    path: readonly PropertyKey[];
    expected?: unknown;
    origin?: unknown;
    minimum?: unknown;
    maximum?: unknown;
    inclusive?: unknown;
    values?: unknown[];
  },
  raw: unknown,
): string {
  if (issue.code === "invalid_type") {
    return `Invalid input: expected ${String(issue.expected)}, received ${receivedName(valueAtPath(raw, issue.path))}`;
  }
  if (issue.code === "too_small" || issue.code === "too_big") {
    const tooSmall = issue.code === "too_small";
    const bound = tooSmall ? issue.minimum : issue.maximum;
    const op = issue.inclusive
      ? tooSmall
        ? ">="
        : "<="
      : tooSmall
        ? ">"
        : "<";
    const head = tooSmall ? "Too small" : "Too big";
    if (issue.origin === "number") {
      return `${head}: expected number to be ${op}${String(bound)}`;
    }
    if (issue.origin === "array") {
      return `${head}: expected array to have ${op}${String(bound)} items`;
    }
    if (issue.origin === "string") {
      return `${head}: expected string to have ${op}${String(bound)} characters`;
    }
    return issue.message;
  }
  if (issue.code === "invalid_value") {
    return `Invalid option: expected one of ${(issue.values ?? [])
      .map((v) => JSON.stringify(v))
      .join("|")}`;
  }
  return issue.message;
}

/**
 * Validate + normalize raw caller input into a NormalizedScenario.
 *
 * Returns `{ ok: true, scenario }` on success, or `{ ok: false, error }`
 * with a `missing_input` / `invalid_input` AdapterError. No calculation
 * is performed when required input is missing.
 */
export function normalizeInputs(
  raw: unknown,
):
  | { ok: true; scenario: NormalizedScenario }
  | { ok: false; error: AdapterError } {
  // ---- Step 1: zod validation. ----
  const parsed = RetirementQuestionInputs.safeParse(raw);
  if (!parsed.success) {
    // Missing essentials are detected from the RAW input object, not
    // from zod's messages: the standalone bundle is built with bun,
    // which drops zod's locale (its English strings are registered
    // via a side-effect-only import, and zod declares
    // "sideEffects": false), so in the bundle every locale-dependent
    // message is the bare "Invalid input" and a message sniff for
    // "received undefined" never fires. A key absent from `raw`, or
    // present with value `undefined` (which zod also treats as
    // missing, and which a direct caller can pass even though JSON
    // cannot express it), is missing; a present-but-null or
    // wrong-typed key still goes through zod below -> invalid_input.
    const rawMissing: string[] =
      raw !== null && typeof raw === "object" && !Array.isArray(raw)
        ? (ESSENTIAL_KEYS as readonly string[]).filter(
            (k) =>
              !(k in raw) ||
              (raw as Record<string, unknown>)[k] === undefined,
          )
        : [];
    if (rawMissing.length > 0) {
      return { ok: false, error: missingInputError(rawMissing) };
    }
    const issues = parsed.error.issues;
    // A "required" failure is zod v4's invalid_type with a message
    // ending in "received undefined" (a present-but-wrong-typed value
    // says "received string"/"received null" instead). Only the
    // six essential keys map to missing_input; everything else is
    // invalid_input. This is a fallback for the unbundled leg, where
    // zod's locale is present; the raw-object check above is what
    // the bundle relies on.
    const missingEssential: string[] = [];
    for (const issue of issues) {
      const field = issue.path[0];
      if (
        typeof field === "string" &&
        (ESSENTIAL_KEYS as readonly string[]).includes(field) &&
        issue.code === "invalid_type" &&
        issue.message.includes("received undefined") &&
        !missingEssential.includes(field)
      ) {
        missingEssential.push(field);
      }
    }
    if (missingEssential.length > 0) {
      // Report in schema order for a stable, predictable message.
      const ordered = ESSENTIAL_KEYS.filter((k) =>
        missingEssential.includes(k),
      );
      return { ok: false, error: missingInputError(ordered) };
    }
    // Field names + messages only — never the caller's values.
    // An unrecognized_keys issue carries the rejected names in
    // `keys` (its path is empty), so expand it to one detail per
    // rejected key: the error names the property it rejected.
    const details = issues.flatMap((issue) => {
      if (issue.code === "unrecognized_keys") {
        // One detail per rejected key, each message naming just its
        // own key: zod's combined message ('Unrecognized keys: "a",
        // "b"') would repeat the whole list on every entry. The
        // per-key message mirrors the singular form zod already
        // produces for a single key; the top-level message still
        // lists every rejected key.
        return issue.keys.map((key) => ({
          field: key,
          message: `Unrecognized key: "${key}"`,
        }));
      }
      return [
        {
          field: issue.path.length > 0 ? issue.path.join(".") : "(input)",
          // Rebuilt from the issue's structured fields, not
          // `issue.message` — the bundle drops zod's locale, so the
          // message itself degrades to bare "Invalid input" there.
          message: detailMessage(issue, raw),
        },
      ];
    });
    const fields = [...new Set(details.map((d) => d.field))];
    return {
      ok: false,
      error: invalidInputError(
        `Invalid input in: ${fields.join(", ")}.`,
        details,
      ),
    };
  }

  const input = parsed.data;
  const assumptions: Assumption[] = [];
  const warnings: string[] = [];
  const record = (
    field: string,
    value: unknown,
    provenance: Provenance,
    note: string,
  ): void => {
    assumptions.push({ field, value, provenance, note });
  };

  // ---- Step 2: cross-field missing checks. ----
  const filingStatus: FilingStatus = input.filingStatus ?? "mfj";
  const isMfj = filingStatus === "mfj";
  const missing: string[] = [];
  if (isMfj && input.spouseAge === undefined) missing.push("spouseAge");
  const ssPrimaryAnnual = input.socialSecurityAnnual ?? 0;
  if (ssPrimaryAnnual > 0 && input.socialSecurityStartAge === undefined) {
    missing.push("socialSecurityStartAge");
  }
  const ssSpouseAnnualRaw = input.spouseSocialSecurityAnnual ?? 0;
  if (
    isMfj &&
    ssSpouseAnnualRaw > 0 &&
    input.spouseSocialSecurityStartAge === undefined
  ) {
    missing.push("spouseSocialSecurityStartAge");
  }
  // Health premiums (Review 3 R3-S1): supplying any premium amount
  // requires the caller to state the spending convention — without
  // it the adapter cannot tell a premium to fund on top of spending
  // from one already inside it, and charging both would double-count.
  const anyPremiumGiven =
    input.healthPremiumAcaHouseholdAnnual !== undefined ||
    input.healthPremiumAcaSingleAnnual !== undefined ||
    input.healthPremiumMedicarePerPersonAnnual !== undefined;
  if (
    anyPremiumGiven &&
    input.spendingIncludesHealthPremiums === undefined
  ) {
    missing.push("spendingIncludesHealthPremiums");
  }
  // Survivor scenario (Engine Review 5, E5-S1): an enabled
  // scenario needs the death year — without it the engine
  // cannot price any survivor year.
  if (
    input.survivorEnabled === true &&
    input.survivorDeathYear === undefined
  ) {
    missing.push("survivorDeathYear");
  }
  if (missing.length > 0) {
    return { ok: false, error: missingInputError(missing) };
  }

  // ---- Step 3: cross-field guards (retirement horizon must exist). ----
  const currentAge = input.currentAge;
  const retirementAge = input.retirementAge ?? currentAge;
  const endAge = input.endAge ?? 95;
  if (retirementAge < currentAge) {
    return {
      ok: false,
      error: invalidInputError(
        "retirementAge must not be before currentAge.",
        [{ field: "retirementAge", message: "must not be before currentAge" }],
      ),
    };
  }
  if (endAge <= retirementAge) {
    return {
      ok: false,
      error: invalidInputError(
        "endAge must be after retirementAge (the plan needs retired years to price).",
        [{ field: "endAge", message: "must be after retirementAge" }],
      ),
    };
  }
  if (endAge > 120) {
    return {
      ok: false,
      error: invalidInputError(
        "endAge must be 120 or less.",
        [{ field: "endAge", message: "must be 120 or less" }],
      ),
    };
  }
  // Compare ages must be live choices: at or after the current age
  // and before the end age. (The adapter also filters, but a past
  // age is an invalid input, not a silent drop.)
  for (const a of input.compareAges ?? []) {
    if (a < currentAge || a >= endAge) {
      return {
        ok: false,
        error: invalidInputError(
          `compareAges must be at or after currentAge (${currentAge}) and before endAge (${endAge}); got ${a}.`,
          [
            {
              field: "compareAges",
              message: `must be ${currentAge}–${endAge - 1}`,
            },
          ],
        ),
      };
    }
  }
  // R8-S2: qualified dividends are the qualified PORTION (1099-DIV
  // Box 1b) of total ordinary dividends (Box 1a), so qualified can
  // never exceed ordinary. Reject instead of silently clamping
  // (the engine's old behaviour): a clamp would price a different
  // income stack than the caller stated, with no signal. This is a
  // breaking validation change — the adapter contract version moved
  // 163 → 164 for it (see types.ts). Zero/omitted semantics:
  // both $0 valid; omitted qualified with ordinary present valid;
  // omitted both valid; omitted ordinary counts as $0 ordinary,
  // so a qualified amount > $0 with ordinary omitted is
  // inconsistent and rejected (the caller stated qualified income
  // with no ordinary total for it to be part of).
  const ordinaryDividendsAnnual = input.ordinaryDividendsAnnual ?? 0;
  const qualifiedDividendsAnnual = input.qualifiedDividendsAnnual ?? 0;
  if (qualifiedDividendsAnnual > ordinaryDividendsAnnual) {
    return {
      ok: false,
      error: invalidInputError(
        "qualifiedDividendsAnnual must not exceed ordinaryDividendsAnnual: qualified dividends are the qualified portion (1099-DIV Box 1b) of total ordinary dividends (Box 1a).",
        [
          {
            field: "qualifiedDividendsAnnual",
            message: `must not exceed ordinaryDividendsAnnual (${ordinaryDividendsAnnual})`,
          },
          {
            field: "ordinaryDividendsAnnual",
            message: `is the total ordinary dividends (Box 1a) and must be at least qualifiedDividendsAnnual (${qualifiedDividendsAnnual})`,
          },
        ],
      ),
    };
  }

  // ---- Step 4: resolve defaults and build the scenario. ----
  const startYear = new Date().getFullYear();
  // The default tax year is the current year clamped to the latest
  // published law year, so from 2027 the default never names a year
  // the tables don't cover (S3).
  const taxYear = input.taxYear ?? Math.min(startYear, latestTaxLawYear());

  // --- Balances (dollars in, cents out). ---
  const pretaxDollars = input.pretax;
  const taxableDollars = input.taxable;
  const rothDollars = input.roth;
  const hsaDollars = input.hsa;
  record("pretax", pretaxDollars, "user", "Provided by caller.");
  record("taxable", taxableDollars, "user", "Provided by caller.");
  record("roth", rothDollars, "user", "Provided by caller.");
  record("hsa", hsaDollars, "user", "Provided by caller.");
  // --- Roth composition (Engine Review C9, Build 2 — W3;
  // primary owner only — the adapter models a single Roth
  // pool with no per-owner split). Null = not entered
  // (assumed-qualified default + unknown flag on any Roth
  // draw). The split divides rothDollars; the lots are
  // copied whole (dollars — the adapter boundary converts
  // to cents).
  const rothIraDollars = input.rothIra ?? null;
  const rothEmployerDollars = input.rothEmployer ?? null;
  const rothContributionBasisDollars = input.rothContributionBasis ?? null;
  const rothConversionLots =
    input.rothConversionLots == null
      ? null
      : input.rothConversionLots.map((l) => ({
          year: l.year,
          taxableAmount: l.taxableAmount,
          nontaxableAmount: l.nontaxableAmount,
        }));
  const firstRothYear = input.firstRothYear ?? null;
  const firstDesignatedRothYear = input.firstDesignatedRothYear ?? null;
  const portfolioCents =
    dollarsToCents(pretaxDollars) +
    dollarsToCents(taxableDollars) +
    dollarsToCents(rothDollars) +
    dollarsToCents(hsaDollars);
  // (Engine Review C6, C6-S2): the PORTFOLIO sum is checked,
  // not just each account — four individually safe balances can
  // still sum past the safe-integer range, and a simulation
  // pool that cannot be represented exactly in cents must be
  // refused, never priced approximately. At the schema's
  // $100,000,000-per-account cap the sum is $400,000,000
  // (40,000,000,000 cents, safe), so this rejects nothing
  // valid today; it is the guard that stays true if the cap
  // ever moves.
  if (!Number.isSafeInteger(portfolioCents)) {
    return {
      ok: false,
      error: invalidInputError(
        "The four account balances together exceed the largest portfolio that can be represented exactly in cents — reduce the balances.",
        [{ field: "pretax", message: "portfolio total is not a safe integer number of cents" }],
      ),
    };
  }

  // --- Spending. ---
  const monthlySpending = input.monthlySpending;
  record("monthlySpending", monthlySpending, "user", "Provided by caller.");
  const annualSpendingCents = Math.round(monthlySpending * 12 * 100);
  // (Engine Review C6, C6-S2): the derived annual figure is
  // checked too — a monthly figure the schema accepts can
  // still annualize past the safe-integer range.
  if (!Number.isSafeInteger(annualSpendingCents)) {
    return {
      ok: false,
      error: invalidInputError(
        "Monthly spending annualizes past the largest amount that can be represented exactly in cents — reduce the monthly spending.",
        [{ field: "monthlySpending", message: "annualized spending is not a safe integer number of cents" }],
      ),
    };
  }

  // --- Minimum annual spending floor (Engine Review 1, E1-S1). ---
  // Optional dollars/yr; omitted (or $0) = no floor, and the
  // adequacy rate is null with it. The floor is evaluated on
  // GROSS spending — the strategy's spending level before the
  // extra-income offset — so for the constant strategy, whose
  // gross never varies, a floor at or below the spending input
  // reads adequacy 100% even in runs where withdrawals went
  // unfunded: the adapter reports the rate beside the funding
  // rate, never instead of it.
  const minimumAnnualSpendingCents =
    input.minimumAnnualSpending == null ||
    input.minimumAnnualSpending === 0
      ? null
      : dollarsToCents(input.minimumAnnualSpending); // (C6-S2) safe-integer guard rides along
  if (
    input.minimumAnnualSpending === undefined ||
    input.minimumAnnualSpending === 0
  ) {
    record(
      "minimumAnnualSpending",
      null,
      "assumption",
      "No minimum yearly spending given — no spending-adequacy rate is reported.",
    );
  } else {
    record(
      "minimumAnnualSpending",
      input.minimumAnnualSpending,
      "user",
      "Provided by caller — the adequacy rate counts runs where every retired year's gross spending stayed at or above this floor.",
    );
  }

  // --- Ages. ---
  record("currentAge", currentAge, "user", "Provided by caller.");
  if (input.retirementAge === undefined) {
    record(
      "retirementAge",
      retirementAge,
      "assumption",
      "No retirement age given — retire now (retirementAge = currentAge).",
    );
  } else {
    record("retirementAge", retirementAge, "user", "Provided by caller.");
  }
  if (input.endAge === undefined) {
    record(
      "endAge",
      endAge,
      "engine_constant",
      "Engine default end age 95 (retirementEngines.ts: raw.endAge ?? 95).",
    );
  } else {
    record("endAge", endAge, "user", "Provided by caller.");
  }
  const birthYearPrimary = startYear - currentAge;
  record(
    "birthYearPrimary",
    birthYearPrimary,
    "assumption",
    "Derived as startYear − currentAge (startYear is the current calendar year).",
  );

  // --- Filing status / household. ---
  if (input.filingStatus === undefined) {
    record(
      "filingStatus",
      filingStatus,
      "assumption",
      'No filing status given — assumed "mfj".',
    );
  } else {
    record("filingStatus", filingStatus, "user", "Provided by caller.");
  }
  const householdSize =
    input.householdSize ?? (isMfj ? 2 : 1);
  if (input.householdSize === undefined) {
    record(
      "householdSize",
      householdSize,
      "assumption",
      isMfj
        ? 'No household size given — assumed 2 for "mfj".'
        : 'No household size given — assumed 1 for single/hoh.',
    );
  } else {
    record("householdSize", householdSize, "user", "Provided by caller.");
  }

  // --- Spouse age / birth year. ---
  let birthYearSpouse: number | null = null;
  if (isMfj) {
    const spouseAge = input.spouseAge as number; // required above
    record("spouseAge", spouseAge, "user", "Provided by caller.");
    birthYearSpouse = startYear - spouseAge;
    record(
      "birthYearSpouse",
      birthYearSpouse,
      "assumption",
      "Derived as startYear − spouseAge (startYear is the current calendar year).",
    );
  } else {
    if (input.spouseAge !== undefined) {
      warnings.push(
        "spouseAge is ignored for single/hoh filing status.",
      );
    }
    record(
      "spouseAge",
      null,
      "assumption",
      "No spouse modeled for single/hoh filing status.",
    );
    record(
      "birthYearSpouse",
      null,
      "assumption",
      "No spouse modeled for single/hoh filing status.",
    );
  }

  // --- Market assumptions: stocks mix, then return / volatility. ---
  const stocksPct = input.stocksPct ?? 95;
  if (input.stocksPct === undefined) {
    record(
      "stocksPct",
      stocksPct,
      "engine_constant",
      "Engine default stock mix 95% (retirementEngines.ts STOCKS_PCT_DEFAULT).",
    );
  } else {
    record("stocksPct", stocksPct, "user", "Provided by caller.");
  }
  // NOTE: an omitted expected return resolves to the engine's
  // flat factory default EXPECTED_RETURN_DEFAULT (5%) — the
  // value a fresh Retirement view seeds and a saved plan falls
  // back to — NOT the stock-mix blend (6.75% at 95% stocks):
  // the blend proved too optimistic and was replaced as the
  // default in build v132. An explicit return (including 0% and
  // negative) is always used exactly as given, and changing the
  // stock mix never moves the default. Volatility still follows
  // the blend (see below).
  const expectedReturnPct =
    input.expectedRealReturnPct ?? EXPECTED_RETURN_DEFAULT;
  if (input.expectedRealReturnPct === undefined) {
    record(
      "expectedRealReturnPct",
      expectedReturnPct,
      "engine_constant",
      "Engine factory default 5% (retirementEngines.ts EXPECTED_RETURN_DEFAULT) — the flat default that replaced the stock-mix blend in build v132.",
    );
  } else {
    record(
      "expectedRealReturnPct",
      expectedReturnPct,
      "user",
      "Provided by caller — the engine's factory default is bypassed.",
    );
  }
  const volatilityPct =
    input.volatilityPct ?? blendedVolPct(stocksPct);
  if (input.volatilityPct === undefined) {
    record(
      "volatilityPct",
      volatilityPct,
      "engine_constant",
      "Derived from the stock mix by the engine's blendedVol: stocks% × 18% + bonds% × 6%.",
    );
  } else {
    record(
      "volatilityPct",
      volatilityPct,
      "user",
      "Provided by caller — the engine's stock-mix blend derivation is bypassed.",
    );
  }

  // --- Strategy. ---
  const strategy: SpendingStrategy = input.strategy ?? "constant";
  if (input.strategy === undefined) {
    record(
      "strategy",
      strategy,
      "assumption",
      'No strategy given — assumed "constant" spending.',
    );
  } else {
    record("strategy", strategy, "user", "Provided by caller.");
  }

  // --- Strategy sub-parameters (engine defaults, disclosed). ---
  // toSimInputs prices these knobs from the engine's defaults, so
  // they are recorded here as engine_constant assumptions instead
  // of silently applying. Each knob applies only when its strategy
  // is the selected one; "constant" records none of them.
  if (strategy === "percent") {
    record(
      "percentOfPortfolio",
      5,
      "engine_constant",
      'The "percent" strategy spends 5% of the start-of-year balance each year (engine default, retirementEngines.ts).',
    );
  } else if (strategy === "guardrails") {
    record(
      "guardrailsCutPct",
      GUARDRAILS_CUT_DEFAULT,
      "engine_constant",
      "Guardrails cut spending 10% when the year's spending rate tops 120% of the starting rate (engine default).",
    );
    record(
      "guardrailsRaisePct",
      GUARDRAILS_RAISE_DEFAULT,
      "engine_constant",
      "Guardrails raise spending 10% when the year's spending rate falls below 80% of the starting rate (engine default).",
    );
    record(
      "guardrailsAdjustmentPct",
      GUARDRAILS_ADJUSTMENT_DEFAULT,
      "engine_constant",
      "Guardrails adjust spending by 10% per rail hit, at most one adjustment a year (engine default).",
    );
  } else if (strategy === "phased") {
    record(
      "phaseStartAge",
      PHASE_START_AGE_DEFAULT,
      "engine_constant",
      "Phased spending stays flat until age 75, then steps down each year (engine default).",
    );
    record(
      "phaseDeclinePct",
      PHASE_DECLINE_PCT_DEFAULT,
      "engine_constant",
      "Phased spending declines 1% a year after the step-down start age (engine default).",
    );
  }

  // --- Social Security. ---
  let ssPrimaryStartAge: number | null = null;
  if (input.socialSecurityAnnual === undefined) {
    record(
      "socialSecurityAnnual",
      0,
      "assumption",
      "No Social Security modeled — none provided.",
    );
  } else {
    record(
      "socialSecurityAnnual",
      ssPrimaryAnnual,
      "user",
      "Provided by caller.",
    );
  }
  if (ssPrimaryAnnual > 0) {
    ssPrimaryStartAge = input.socialSecurityStartAge as number; // required above
    record(
      "socialSecurityStartAge",
      ssPrimaryStartAge,
      "user",
      "Provided by caller.",
    );
  } else {
    record(
      "socialSecurityStartAge",
      null,
      "assumption",
      "No start age applies — no Social Security modeled.",
    );
  }
  let ssSpouseAnnual = 0;
  let ssSpouseStartAge: number | null = null;
  if (isMfj) {
    if (input.spouseSocialSecurityAnnual === undefined) {
      record(
        "spouseSocialSecurityAnnual",
        0,
        "assumption",
        "No spouse Social Security modeled — none provided.",
      );
    } else {
      ssSpouseAnnual = ssSpouseAnnualRaw;
      record(
        "spouseSocialSecurityAnnual",
        ssSpouseAnnual,
        "user",
        "Provided by caller.",
      );
    }
    if (ssSpouseAnnual > 0) {
      ssSpouseStartAge = input.spouseSocialSecurityStartAge as number; // required above
      record(
        "spouseSocialSecurityStartAge",
        ssSpouseStartAge,
        "user",
        "Provided by caller.",
      );
    } else {
      record(
        "spouseSocialSecurityStartAge",
        null,
        "assumption",
        "No start age applies — no spouse Social Security modeled.",
      );
    }
  } else {
    if (input.spouseSocialSecurityAnnual !== undefined) {
      warnings.push(
        "Spouse Social Security is ignored for single/hoh filing status.",
      );
    }
    record(
      "spouseSocialSecurityAnnual",
      0,
      "assumption",
      "No spouse Social Security modeled for single/hoh filing status.",
    );
    record(
      "spouseSocialSecurityStartAge",
      null,
      "assumption",
      "No spouse Social Security modeled for single/hoh filing status.",
    );
  }

  // --- Taxable basis. ---
  const taxableBasisBlank = input.taxableBasisPct === undefined;
  const taxableBasisPct = input.taxableBasisPct ?? 100;
  if (taxableBasisBlank) {
    record(
      "taxableBasisPct",
      100,
      "assumption",
      "No basis provided — modeled as 100% basis, no gains on draws (engine blank-basis path: untracked taxable money lands at 100% basis).",
    );
  } else {
    record("taxableBasisPct", taxableBasisPct, "user", "Provided by caller.");
  }
  record(
    "taxableBasisBlank",
    taxableBasisBlank,
    "assumption",
    taxableBasisBlank
      ? "Basis was not provided, so the 100% basis above is an assumption."
      : "Basis was provided by the caller.",
  );

  // --- Taxable yields (null = none modeled; explicit 0 is user data). ---
  if (input.taxableDividendYieldPct === undefined) {
    record(
      "taxableDividendYieldPct",
      null,
      "assumption",
      "No taxable yield modeled — dividends/interest $0.",
    );
  } else {
    record(
      "taxableDividendYieldPct",
      input.taxableDividendYieldPct,
      "user",
      "Provided by caller.",
    );
  }
  if (input.taxableInterestYieldPct === undefined) {
    record(
      "taxableInterestYieldPct",
      null,
      "assumption",
      "No taxable yield modeled — dividends/interest $0.",
    );
  } else {
    record(
      "taxableInterestYieldPct",
      input.taxableInterestYieldPct,
      "user",
      "Provided by caller.",
    );
  }

  // --- Other annual income. ---
  const otherOrdinaryAnnual = input.otherOrdinaryAnnual ?? 0;
  if (input.otherOrdinaryAnnual === undefined) {
    record(
      "otherOrdinaryAnnual",
      0,
      "assumption",
      "No amount entered — $0.",
    );
  } else {
    record(
      "otherOrdinaryAnnual",
      otherOrdinaryAnnual,
      "user",
      "Provided by caller.",
    );
  }
  const taxExemptInterestAnnual = input.taxExemptInterestAnnual ?? 0;
  if (input.taxExemptInterestAnnual === undefined) {
    record(
      "taxExemptInterestAnnual",
      0,
      "assumption",
      "No amount entered — $0.",
    );
  } else {
    record(
      "taxExemptInterestAnnual",
      taxExemptInterestAnnual,
      "user",
      "Provided by caller.",
    );
  }

  // --- ACA benchmarks. ---
  const acaBenchmarkCouple = input.acaBenchmarkCouple ?? null;
  const acaBenchmarkSingle = input.acaBenchmarkSingle ?? null;
  const acaBenchmarkFamily = input.acaBenchmarkFamily ?? null;
  for (const [field, value] of [
    ["acaBenchmarkCouple", acaBenchmarkCouple],
    ["acaBenchmarkSingle", acaBenchmarkSingle],
    ["acaBenchmarkFamily", acaBenchmarkFamily],
  ] as const) {
    if (value === null) {
      record(
        field,
        null,
        "assumption",
        "No ACA benchmark provided for this household size — no credit modeled for it.",
      );
    } else {
      record(field, value, "user", "Provided by caller.");
    }
  }
  if (
    acaBenchmarkCouple === null &&
    acaBenchmarkSingle === null &&
    acaBenchmarkFamily === null
  ) {
    warnings.push(
      "No ACA benchmark provided — ACA premium credits are not modeled (credit $0).",
    );
  }

  // --- Prior-year returns for the IRMAA lookback (E6-S1). ---
  // Zod already validated the shape (integer year 1900–2200,
  // finite MAGI, known filing status). Deduplicate by tax year
  // — the LAST entry wins — and sort ascending, so the seed the
  // adapter builds is deterministic regardless of caller order.
  // An empty array is null (none supplied), never an empty seed.
  const priorYearMagi =
    input.priorYearMagi == null || input.priorYearMagi.length === 0
      ? null
      : [...input.priorYearMagi]
          .sort((a, b) => a.taxYear - b.taxYear)
          .reduce<
            {
              taxYear: number;
              magi: number;
              filingStatus: "mfj" | "single" | "hoh";
            }[]
          >((acc, e) => {
            const i = acc.findIndex((x) => x.taxYear === e.taxYear);
            const entry = {
              taxYear: e.taxYear,
              magi: e.magi,
              filingStatus: e.filingStatus,
            };
            if (i >= 0) acc[i] = entry;
            else acc.push(entry);
            return acc;
          }, []);
  record(
    "priorYearMagi",
    priorYearMagi,
    "user",
    priorYearMagi == null
      ? "No prior-year returns supplied — a premium year with no recorded lookback prices $0 of IRMAA and is flagged unknown."
      : "Provided by caller.",
  );

  // --- Health insurance premiums (Review 3 R3-S1). ---
  // The engine's v208 term activates when ANY amount is entered:
  // spending is then read as EXCLUDING premiums and the year's
  // actual premium is funded on top. When the caller declares
  // the premiums are already inside monthlySpending, the amounts
  // are recorded (user provenance) but never wired to the engine
  // — wiring them would fund them a second time on top of the
  // spending that already contains them. An explicit 0 is an
  // entered amount (it activates the term and caps the retained
  // ACA credit at that $0 premium — the engine's R3-M2 rule).
  const healthPremiumAcaHousehold =
    input.healthPremiumAcaHouseholdAnnual ?? null;
  const healthPremiumAcaSingle =
    input.healthPremiumAcaSingleAnnual ?? null;
  const healthPremiumMedicarePerPerson =
    input.healthPremiumMedicarePerPersonAnnual ?? null;
  const premiumsGiven = anyPremiumGiven;
  const spendingIncludesHealthPremiums =
    input.spendingIncludesHealthPremiums ?? null;
  // Derived flag the tier notes (and the adapter) wire from: the
  // v208 term is active exactly when a premium was given AND the
  // caller declared spending excludes premiums. It is computed
  // here, before the tier notes, because a null tier's note
  // depends on whether the term is active (pass-1 SHOULD-1).
  const premiumsCharged =
    premiumsGiven && spendingIncludesHealthPremiums === false;
  for (const [field, value] of [
    ["healthPremiumAcaHouseholdAnnual", healthPremiumAcaHousehold],
    ["healthPremiumAcaSingleAnnual", healthPremiumAcaSingle],
    [
      "healthPremiumMedicarePerPersonAnnual",
      healthPremiumMedicarePerPerson,
    ],
  ] as const) {
    if (value === null) {
      record(
        field,
        null,
        "assumption",
        field === "healthPremiumMedicarePerPersonAnnual"
          ? "No Medicare premium provided — no Medicare premium is modeled for this tier (a null Medicare amount has no benchmark fallback)."
          : premiumsCharged
            ? "No premium provided for this tier — with the premium term active, the engine falls back to the year's benchmark for this tier."
            : "No health premium provided for this tier — no premium modeled for it.",
      );
    } else {
      record(field, value, "user", "Provided by caller.");
    }
  }
  if (spendingIncludesHealthPremiums === null) {
    // Reachable only when no premium was given: a premium without
    // a convention is rejected in Step 2 above.
    record(
      "spendingIncludesHealthPremiums",
      null,
      "assumption",
      "No health premium fields were given, so no spending convention applies.",
    );
  } else {
    record(
      "spendingIncludesHealthPremiums",
      spendingIncludesHealthPremiums,
      "user",
      "Provided by caller.",
    );
  }
  // Derived flag the adapter wires from (never user input).
  // (premiumsCharged is computed above, with the tier notes.)
  const premiumsInSpending =
    premiumsGiven && spendingIncludesHealthPremiums === true;
  record(
    "premiumsCharged",
    premiumsCharged,
    "assumption",
    premiumsCharged
      ? "Health premiums are funded on top of monthlySpending: the caller declared spending excludes premiums, so the engine's v208 term is wired."
      : premiumsInSpending
        ? "Health premiums are NOT charged again: the caller declared they are already inside monthlySpending, so the engine funds spending verbatim and the supplied amounts are recorded for reference only."
        : "No health premium is charged: no premium fields were given.",
  );
  if (premiumsInSpending) {
    warnings.push(
      "Monthly spending already includes health premiums, so the supplied premium amounts are recorded but not charged again — the engine funds spending verbatim. Gross/net premium breakdowns are not priced in this mode.",
    );
  }

  // --- State tax. ---
  const rawState =
    input.state === undefined ? "" : input.state.trim();
  let residenceState: ResidenceState = "other";
  let stateRatePct = 0;
  let stateLabel: string | null = null;
  if (rawState === "") {
    record(
      "state",
      null,
      "assumption",
      "No state given — no state tax modeled.",
    );
    stateRatePct = input.stateRatePct ?? 0;
    if (input.stateRatePct === undefined) {
      record(
        "stateRatePct",
        0,
        "assumption",
        "No state given — no state tax modeled.",
      );
    } else {
      record(
        "stateRatePct",
        stateRatePct,
        "user",
        "Provided by caller, but no state was given so no state tax is modeled.",
      );
    }
  } else if (
    rawState.toLowerCase() === "wa" ||
    rawState.toLowerCase() === "washington"
  ) {
    residenceState = "WA";
    stateLabel = "WA";
    record("state", "WA", "user", "Provided by caller (normalized to WA).");
    stateRatePct = input.stateRatePct ?? 0;
    if (input.stateRatePct === undefined) {
      record(
        "stateRatePct",
        0,
        "assumption",
        "WA — no income-tax rate applies; the engine prices WA via the WA excise path.",
      );
    } else {
      warnings.push(
        "A state tax rate was supplied for WA but is ignored — the engine prices WA via the WA excise path, not an income-tax rate.",
      );
      record(
        "stateRatePct",
        stateRatePct,
        "user",
        "Provided by caller, but ignored for WA — the engine prices WA via the WA excise path.",
      );
    }
  } else {
    residenceState = "other";
    stateLabel =
      rawState.length === 2 ? rawState.toUpperCase() : rawState;
    record("state", stateLabel, "user", "Provided by caller.");
    stateRatePct = input.stateRatePct ?? 0;
    if (input.stateRatePct === undefined) {
      warnings.push(
        "No state tax rate provided — state tax modeled as $0.",
      );
      record(
        "stateRatePct",
        0,
        "assumption",
        "No state rate provided — state tax modeled as $0.",
      );
    } else {
      record("stateRatePct", stateRatePct, "user", "Provided by caller.");
    }
  }
  record(
    "residenceState",
    residenceState,
    "assumption",
    residenceState === "WA"
      ? "Washington residence — WA excise path."
      : "Non-WA residence — state income-tax rate applies (if given).",
  );

  // --- Tax year / start year. ---
  record("startYear", startYear, "assumption", "Current calendar year.");
  if (input.taxYear === undefined) {
    record(
      "taxYear",
      taxYear,
      "assumption",
      startYear > latestTaxLawYear()
        ? `No tax year given — defaults to the latest published law year (${taxYear}); the current year (${startYear}) is beyond the published tables.`
        : "No tax year given — defaults to the current calendar year (startYear).",
    );
  } else {
    record("taxYear", taxYear, "user", "Provided by caller.");
  }

  // --- Work-years inputs. ---
  // salaryAnnual stays null when omitted: it is only needed by the
  // work-years tool, and the adapter's work-years function returns
  // missing_input if salary is null — it is NOT missing_input here.
  const salaryAnnual = input.salaryAnnual ?? null;
  if (input.salaryAnnual === undefined) {
    record(
      "salaryAnnual",
      null,
      "assumption",
      "Not provided — only needed by the work-years tool.",
    );
  } else {
    record("salaryAnnual", salaryAnnual, "user", "Provided by caller.");
  }
  const employer401kAnnual = input.employer401kAnnual ?? 0;
  if (input.employer401kAnnual === undefined) {
    record(
      "employer401kAnnual",
      0,
      "assumption",
      "No amount entered — $0.",
    );
  } else {
    record(
      "employer401kAnnual",
      employer401kAnnual,
      "user",
      "Provided by caller.",
    );
  }
  const employerHsaAnnual = input.employerHsaAnnual ?? 0;
  if (input.employerHsaAnnual === undefined) {
    record(
      "employerHsaAnnual",
      0,
      "assumption",
      "No amount entered — $0.",
    );
  } else {
    record(
      "employerHsaAnnual",
      employerHsaAnnual,
      "user",
      "Provided by caller.",
    );
  }
  // Medicare enrollment age: null (omitted or explicit) means NO
  // enrollment is modeled during the work years — the engine keeps
  // HSA contributions going (employee and employer) while it is
  // null. It is never defaulted to 65: turning 65 makes the
  // primary eligible, not enrolled.
  const medicareAgePrimary = input.medicareAgePrimary ?? null;
  if (input.medicareAgePrimary === undefined) {
    record(
      "medicareAgePrimary",
      null,
      "assumption",
      "Not provided — no Medicare enrollment is modeled during the work years, so HSA contributions (employee and employer) continue through the work years. Eligibility at 65 is not enrollment.",
    );
  } else if (input.medicareAgePrimary === null) {
    record(
      "medicareAgePrimary",
      null,
      "user",
      "Provided by caller: no Medicare enrollment is modeled during the work years.",
    );
  } else {
    record(
      "medicareAgePrimary",
      medicareAgePrimary,
      "user",
      "Provided by caller: the engine stops all HSA contributions (employee and employer) in work years at or after this age.",
    );
  }

  // --- Explicit HSA inputs (Engine Review 7, E7-S1) and the
  // prior-year wage input (E7-S2). Each stays null when
  // omitted so the engine can tell "not entered" from an
  // explicit value and record its fallback as an assumption
  // on the priced rows — never silently.
  const hsaCoverage = input.hsaCoverage ?? null;
  if (input.hsaCoverage === undefined) {
    record(
      "hsaCoverage",
      null,
      "assumption",
      "Not provided — the HSA limit falls back to filing status (family for joint filers, self-only otherwise), recorded as an assumption on the priced work years.",
    );
  } else {
    record("hsaCoverage", hsaCoverage, "user", "Provided by caller.");
  }
  const hsaEligible = input.hsaEligible ?? null;
  if (input.hsaEligible === undefined) {
    record(
      "hsaEligible",
      null,
      "assumption",
      "Not provided — HSA eligibility is assumed unless Medicare enrollment ends it, recorded as an assumption on the priced work years.",
    );
  } else {
    record("hsaEligible", hsaEligible, "user", "Provided by caller.");
  }

  const priorYearWagesAnnual = input.priorYearWagesAnnual ?? null;
  if (input.priorYearWagesAnnual === undefined) {
    record(
      "priorYearWagesAnnual",
      null,
      "assumption",
      "Not provided — the first modeled work year's §414(v)(7) test uses that year's own Box-3 wages as a proxy for the prior year's, recorded as an assumption on the first priced work year.",
    );
  } else {
    record(
      "priorYearWagesAnnual",
      priorYearWagesAnnual,
      "user",
      "Provided by caller.",
    );
  }

  // --- Inflation: always 0 (today's dollars). ---
  record(
    "inflationPct",
    0,
    "assumption",
    "Today's dollars; law rows deflate non-indexed figures at 0%.",
  );

  // --- Single-year tax inputs (each defaults to $0). ---
  const singleYear = {
    interest: input.interestAnnual ?? 0,
    ordinaryDividends: input.ordinaryDividendsAnnual ?? 0,
    qualifiedDividends: input.qualifiedDividendsAnnual ?? 0,
    conversion: input.conversionAnnual ?? 0,
    spendingDraw: input.spendingDrawAnnual ?? 0,
    cashDraw: input.cashDrawAnnual ?? 0,
    rothDraw: input.rothDrawAnnual ?? 0,
    // Roth composition (Engine Review C9, Build 2 — W3):
    // the scenario's own composition, so the single-year
    // rothDraw prices on the same facts as the plan march.
    rothBalance: rothDollars,
    rothIraBalance: rothIraDollars,
    rothEmployerBalance: rothEmployerDollars,
    rothContributionBasis: rothContributionBasisDollars,
    rothConversionLots,
    firstRothYear,
    firstDesignatedRothYear,
    // R6-S1/R6-S2: null when omitted — the adapter must tell
    // "not entered" from an explicit $0 (a $0 sale prices no
    // gain/loss; no balance entered prices no RMD; a $0 balance
    // prices a $0 RMD). A basis entered with no sale is kept
    // here and zeroed at the engine boundary in the adapter:
    // pricePlaygroundYear computes stockGain = sold − basis, so
    // a lone basis would otherwise invent a loss.
    stockSold: input.stockSoldAnnual ?? null,
    stockBasis: input.stockBasisAnnual ?? null,
    pretaxPriorYearEnd: input.pretaxPriorYearEndAnnual ?? null,
    pretaxSpousePriorYearEnd: input.pretaxSpousePriorYearEndAnnual ?? null,
    rmdAlreadyReceived: input.rmdAlreadyReceivedAnnual ?? null,
    primarySoleBeneficiaryOfSpouse:
      input.primarySoleBeneficiaryOfSpouse ?? null,
    firstRmdDeferralPrimary: input.firstRmdDeferralPrimary ?? null,
    firstRmdDeferralSpouse: input.firstRmdDeferralSpouse ?? null,
    firstRmdDeferredCarryPrimary:
      input.firstRmdDeferredCarryPrimaryAnnual ?? null,
    firstRmdDeferredCarrySpouse:
      input.firstRmdDeferredCarrySpouseAnnual ?? null,
  };
  const singleYearInputs = [
    ["singleYear.interest", input.interestAnnual, singleYear.interest],
    [
      "singleYear.ordinaryDividends",
      input.ordinaryDividendsAnnual,
      singleYear.ordinaryDividends,
    ],
    [
      "singleYear.qualifiedDividends",
      input.qualifiedDividendsAnnual,
      singleYear.qualifiedDividends,
    ],
    ["singleYear.conversion", input.conversionAnnual, singleYear.conversion],
    [
      "singleYear.spendingDraw",
      input.spendingDrawAnnual,
      singleYear.spendingDraw,
    ],
    ["singleYear.cashDraw", input.cashDrawAnnual, singleYear.cashDraw],
    ["singleYear.rothDraw", input.rothDrawAnnual, singleYear.rothDraw],
  ] as const;
  for (const [field, rawValue, value] of singleYearInputs) {
    if (rawValue === undefined) {
      record(field, value, "assumption", "No amount entered — $0.");
    } else {
      record(field, value, "user", "Provided by caller.");
    }
  }
  // The nullable single-year inputs record null (not $0) when
  // omitted, with a note naming what the omission means.
  const singleYearNullableInputs = [
    [
      "singleYear.stockSold",
      input.stockSoldAnnual,
      singleYear.stockSold,
      "No sale entered — no taxable share sale is priced.",
    ],
    [
      "singleYear.stockBasis",
      input.stockBasisAnnual,
      singleYear.stockBasis,
      "No basis entered — a sale prices with $0 basis (whole proceeds as gain) unless a basis is given.",
    ],
    [
      "singleYear.pretaxPriorYearEnd",
      input.pretaxPriorYearEndAnnual,
      singleYear.pretaxPriorYearEnd,
      "No prior-Dec-31 pre-tax balance entered — no RMD is priced from the primary's balance.",
    ],
    [
      "singleYear.pretaxSpousePriorYearEnd",
      input.pretaxSpousePriorYearEndAnnual,
      singleYear.pretaxSpousePriorYearEnd,
      "No prior-Dec-31 spouse pre-tax balance entered — no spouse RMD is priced.",
    ],
    [
      "singleYear.rmdAlreadyReceived",
      input.rmdAlreadyReceivedAnnual,
      singleYear.rmdAlreadyReceived,
      "No RMD already received entered — $0 (the full computed RMD is added).",
    ],
    [
      "singleYear.primarySoleBeneficiaryOfSpouse",
      input.primarySoleBeneficiaryOfSpouse,
      singleYear.primarySoleBeneficiaryOfSpouse,
      "Not established whether the primary is the spouse's sole beneficiary — the spouse's RMD prices on the Uniform Lifetime Table.",
    ],
    [
      "singleYear.firstRmdDeferralPrimary",
      input.firstRmdDeferralPrimary,
      singleYear.firstRmdDeferralPrimary,
      "No deferral elected for the primary's first RMD — it is paid in its own year.",
    ],
    [
      "singleYear.firstRmdDeferralSpouse",
      input.firstRmdDeferralSpouse,
      singleYear.firstRmdDeferralSpouse,
      "No deferral elected for the spouse's first RMD — it is paid in its own year.",
    ],
    [
      "singleYear.firstRmdDeferredCarryPrimary",
      input.firstRmdDeferredCarryPrimaryAnnual,
      singleYear.firstRmdDeferredCarryPrimary,
      "No first RMD deferred from a prior year for the primary — $0 carry.",
    ],
    [
      "singleYear.firstRmdDeferredCarrySpouse",
      input.firstRmdDeferredCarrySpouseAnnual,
      singleYear.firstRmdDeferredCarrySpouse,
      "No first RMD deferred from a prior year for the spouse — $0 carry.",
    ],
  ] as const;
  for (const [field, rawValue, value, omittedNote] of
    singleYearNullableInputs) {
    if (rawValue === undefined) {
      record(field, value, "assumption", omittedNote);
    } else {
      record(field, value, "user", "Provided by caller.");
    }
  }

  // --- Monte Carlo. ---
  const mcSeed = input.mcSeed ?? 12345;
  if (input.mcSeed === undefined) {
    record(
      "mcSeed",
      mcSeed,
      "engine_constant",
      "Engine default Monte Carlo seed 12345 (MONTE_CARLO_TAB_SEED_DEFAULT).",
    );
  } else {
    record("mcSeed", mcSeed, "user", "Provided by caller.");
  }
  const mcRuns = input.mcRuns ?? 1000;
  if (input.mcRuns === undefined) {
    record(
      "mcRuns",
      mcRuns,
      "engine_constant",
      "Engine default Monte Carlo runs 1000 (MONTE_CARLO_TAB_RUNS).",
    );
  } else {
    record("mcRuns", mcRuns, "user", "Provided by caller.");
  }

  // --- Compare ages: [] here (the adapter defaults to
  // [retirementAge, retirementAge+2, retirementAge+5]); no assumption
  // entry when omitted, per spec. ---
  const compareAges = input.compareAges ?? [];
  if (input.compareAges !== undefined) {
    record("compareAges", compareAges, "user", "Provided by caller.");
  }

  // Caller-supplied keys, in FIELD_ORDER (see the interface note).
  const suppliedFields = FIELD_ORDER.filter((f) => f in input);

  // --- Comparison scope: "limited" unless the caller asks for "full".
  // Limited is the fixed small comparison each tool has always run
  // (3 withdrawal orders / 4 conversion fills); full prices the
  // engine's whole candidate space for that tool. The default keeps
  // every existing call's shape and figures unchanged. ---
  const comparisonScope = input.comparisonScope ?? "limited";
  if (input.comparisonScope === undefined) {
    record(
      "comparisonScope",
      comparisonScope,
      "assumption",
      'No comparison scope given — assumed "limited": the fixed small comparison (3 withdrawal orders / 4 conversion fills). Pass "full" for the engine\'s whole candidate space.',
    );
  } else {
    record(
      "comparisonScope",
      comparisonScope,
      "user",
      "Provided by caller.",
    );
  }

  // --- First-RMD deferral + survivor scenario (Engine Review 5,
  // E5-S1/S2). ---
  const survivorEnabled = input.survivorEnabled === true;
  const survivorWho = input.survivorWho ?? "primary";
  const survivorDeathYear = input.survivorDeathYear ?? null;
  const survivorClaimAge = input.survivorClaimAge ?? null;
  const hsaOwner = input.hsaOwner ?? null;
  const firstRmdDeferralPrimary = input.firstRmdDeferralPrimary ?? null;
  const firstRmdDeferralSpouse = input.firstRmdDeferralSpouse ?? null;
  record(
    "survivorEnabled",
    survivorEnabled,
    input.survivorEnabled === undefined ? "assumption" : "user",
    survivorEnabled
      ? "Survivor scenario on — one spouse dies in the given year; survivor years price under Single from the year after."
      : "No survivor scenario — both spouses modeled through the plan horizon.",
  );
  record(
    "survivorWho",
    survivorWho,
    input.survivorWho === undefined ? "assumption" : "user",
    input.survivorWho === undefined
      ? "No survivor named — the primary is assumed to be the one who dies."
      : "Provided by caller.",
  );
  record(
    "survivorDeathYear",
    survivorDeathYear,
    input.survivorDeathYear === undefined ? "assumption" : "user",
    input.survivorDeathYear === undefined
      ? "No death year — no survivor scenario is priced."
      : "Provided by caller.",
  );
  record(
    "survivorClaimAge",
    survivorClaimAge,
    input.survivorClaimAge === undefined ? "assumption" : "user",
    input.survivorClaimAge === undefined
      ? "No survivor claiming age entered — survivor years price on the simplified max-of-two-benefits rule."
      : "Provided by caller.",
  );
  record(
    "hsaOwner",
    hsaOwner,
    input.hsaOwner === undefined ? "assumption" : "user",
    input.hsaOwner === undefined
      ? "No HSA owner entered — the pre-65 additional-tax gate reads the primary's age (the survivor's once combined)."
      : "Provided by caller.",
  );
  record(
    "firstRmdDeferralPrimary",
    firstRmdDeferralPrimary,
    input.firstRmdDeferralPrimary === undefined ? "assumption" : "user",
    input.firstRmdDeferralPrimary === undefined
      ? "No deferral elected for the primary's first RMD — it is paid in its own year."
      : "Provided by caller.",
  );
  record(
    "firstRmdDeferralSpouse",
    firstRmdDeferralSpouse,
    input.firstRmdDeferralSpouse === undefined ? "assumption" : "user",
    input.firstRmdDeferralSpouse === undefined
      ? "No deferral elected for the spouse's first RMD — it is paid in its own year."
      : "Provided by caller.",
  );
  if (survivorClaimAge != null && !survivorEnabled) {
    warnings.push(
      "survivorClaimAge has no effect without a survivor scenario (survivorEnabled + survivorDeathYear) — survivor years price on the simplified max-of-two-benefits rule.",
    );
  }

  const scenario: NormalizedScenario = {
    portfolioCents,
    annualSpendingCents,
    minimumAnnualSpendingCents,
    currentAge,
    retirementAge,
    endAge,
    birthYearPrimary,
    birthYearSpouse,
    filingStatus,
    householdSize,
    stocksPct,
    expectedReturnPct,
    volatilityPct,
    strategy,
    ssPrimaryAnnual,
    ssPrimaryStartAge,
    ssSpouseAnnual,
    ssSpouseStartAge,
    firstRmdDeferralPrimary,
    firstRmdDeferralSpouse,
    survivorEnabled,
    survivorWho,
    survivorDeathYear,
    survivorClaimAge,
    hsaOwner,
    pretaxDollars,
    taxableDollars,
    rothDollars,
    rothIraDollars,
    rothEmployerDollars,
    rothContributionBasisDollars,
    rothConversionLots,
    firstRothYear,
    firstDesignatedRothYear,
    hsaDollars,
    taxableBasisPct,
    taxableBasisBlank,
    taxableDividendYieldPct: input.taxableDividendYieldPct ?? null,
    taxableInterestYieldPct: input.taxableInterestYieldPct ?? null,
    otherOrdinaryAnnual,
    taxExemptInterestAnnual,
    acaBenchmarkCouple,
    acaBenchmarkSingle,
    acaBenchmarkFamily,
    priorYearMagi,
    healthPremiumAcaHousehold,
    healthPremiumAcaSingle,
    healthPremiumMedicarePerPerson,
    spendingIncludesHealthPremiums,
    premiumsCharged,
    premiumsInSpending,
    stateRatePct,
    residenceState,
    stateLabel,
    taxYear,
    startYear,
    salaryAnnual,
    employer401kAnnual,
    employerHsaAnnual,
    hsaCoverage,
    hsaEligible,
    medicareAgePrimary,
    priorYearWagesAnnual,
    inflationPct: 0,
    singleYear,
    mcSeed,
    mcRuns,
    compareAges,
    suppliedFields,
    comparisonScope,
    assumptions,
    warnings,
  };
  return { ok: true, scenario };
}

/**
 * User-facing view of a normalized scenario, in DOLLARS (the units the
 * caller thinks in). The adapter uses this for `effectiveInputs`.
 * Internal cent fields are not included, except through their dollar
 * equivalents (annualSpending / portfolioDollars); provenance lives in
 * `scenario.assumptions`, not here.
 */
export function publicEffectiveInputs(
  scenario: NormalizedScenario,
): Record<string, unknown> {
  const monthlySpending =
    Math.round(scenario.annualSpendingCents / 12) / 100;
  return {
    pretax: scenario.pretaxDollars,
    taxable: scenario.taxableDollars,
    roth: scenario.rothDollars,
    hsa: scenario.hsaDollars,
    portfolioDollars:
      scenario.pretaxDollars +
      scenario.taxableDollars +
      scenario.rothDollars +
      scenario.hsaDollars,
    monthlySpending,
    annualSpending: scenario.annualSpendingCents / 100,
    minimumAnnualSpending:
      scenario.minimumAnnualSpendingCents == null
        ? null
        : scenario.minimumAnnualSpendingCents / 100,
    currentAge: scenario.currentAge,
    spouseAge:
      scenario.birthYearSpouse === null
        ? null
        : scenario.startYear - scenario.birthYearSpouse,
    retirementAge: scenario.retirementAge,
    endAge: scenario.endAge,
    birthYearPrimary: scenario.birthYearPrimary,
    birthYearSpouse: scenario.birthYearSpouse,
    filingStatus: scenario.filingStatus,
    householdSize: scenario.householdSize,
    stocksPct: scenario.stocksPct,
    expectedRealReturnPct: scenario.expectedReturnPct,
    volatilityPct: scenario.volatilityPct,
    strategy: scenario.strategy,
    socialSecurityAnnual: scenario.ssPrimaryAnnual,
    socialSecurityStartAge: scenario.ssPrimaryStartAge,
    spouseSocialSecurityAnnual: scenario.ssSpouseAnnual,
    spouseSocialSecurityStartAge: scenario.ssSpouseStartAge,
    taxableBasisPct: scenario.taxableBasisPct,
    taxableBasisBlank: scenario.taxableBasisBlank,
    taxableDividendYieldPct: scenario.taxableDividendYieldPct,
    taxableInterestYieldPct: scenario.taxableInterestYieldPct,
    otherOrdinaryAnnual: scenario.otherOrdinaryAnnual,
    taxExemptInterestAnnual: scenario.taxExemptInterestAnnual,
    acaBenchmarkCouple: scenario.acaBenchmarkCouple,
    acaBenchmarkSingle: scenario.acaBenchmarkSingle,
    acaBenchmarkFamily: scenario.acaBenchmarkFamily,
    priorYearMagi:
      scenario.priorYearMagi == null
        ? null
        : scenario.priorYearMagi.map((e) => ({ ...e })),
    healthPremiumAcaHouseholdAnnual: scenario.healthPremiumAcaHousehold,
    healthPremiumAcaSingleAnnual: scenario.healthPremiumAcaSingle,
    healthPremiumMedicarePerPersonAnnual:
      scenario.healthPremiumMedicarePerPerson,
    spendingIncludesHealthPremiums: scenario.spendingIncludesHealthPremiums,
    premiumsCharged: scenario.premiumsCharged,
    premiumsInSpending: scenario.premiumsInSpending,
    state: scenario.stateLabel,
    residenceState: scenario.residenceState,
    stateRatePct: scenario.stateRatePct,
    taxYear: scenario.taxYear,
    startYear: scenario.startYear,
    salaryAnnual: scenario.salaryAnnual,
    employer401kAnnual: scenario.employer401kAnnual,
    employerHsaAnnual: scenario.employerHsaAnnual,
    hsaCoverage: scenario.hsaCoverage,
    hsaEligible: scenario.hsaEligible,
    medicareAgePrimary: scenario.medicareAgePrimary,
    priorYearWagesAnnual: scenario.priorYearWagesAnnual,
    inflationPct: scenario.inflationPct,
    singleYear: { ...scenario.singleYear },
    mcSeed: scenario.mcSeed,
    mcRuns: scenario.mcRuns,
    compareAges: [...scenario.compareAges],
    comparisonScope: scenario.comparisonScope,
  };
}
