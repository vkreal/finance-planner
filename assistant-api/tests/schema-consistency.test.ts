// schema-consistency.test.ts — the advertised JSON Schema (what an AI
// client reads from tools/list) must agree exactly with the accepting
// zod schema (what normalizeInputs validates). A client following
// tools/list must never send a field the validator silently strips.
//
// Regression: the first build advertised ssPrimaryAnnual /
// ssPrimaryStartAge / ssSpouseAnnual / ssSpouseStartAge /
// expectedReturnPct / residenceState / a nested singleYear object /
// taxYear up to 2027 — none of which the validator accepts. A client
// following that schema priced a plan with no Social Security, no
// return override, and no single-year amounts. The fix reconciled
// tools.ts to schema.ts; this file pins the reconciliation.

import { describe, expect, test } from "bun:test";
import { BASE_INPUT_SCHEMA, dispatchTool } from "../src/tools";
import { latestTaxLawYear, normalizeInputs } from "../src/normalize";
import { TAX_LAW_YEARS } from "../../server/src/taxLaw";
import { RetirementQuestionInputs } from "../src/schema";
import { ESSENTIAL_KEYS, fictionalScenario } from "./helpers";

const zodKeys = Object.keys(RetirementQuestionInputs.shape).sort();

function schemaProps(): string[] {
  const props = (BASE_INPUT_SCHEMA as Record<string, unknown>)
    .properties as Record<string, unknown>;
  return Object.keys(props).sort();
}

describe("advertised schema == accepting schema", () => {
  test("BASE_INPUT_SCHEMA property names are exactly the zod keys", async () => {
    expect(schemaProps()).toEqual(zodKeys);
  });

  test("BASE_INPUT_SCHEMA required list is exactly the six essentials", async () => {
    expect(BASE_INPUT_SCHEMA.required).toEqual([...ESSENTIAL_KEYS]);
  });

  test("taxYear range in the advertised schema is derived from the law table", async () => {
    const props = (BASE_INPUT_SCHEMA as Record<string, unknown>)
      .properties as Record<string, Record<string, unknown>>;
    expect(props.taxYear.maximum).toBe(latestTaxLawYear());
    expect(props.taxYear.minimum).toBe(
      Math.min(...TAX_LAW_YEARS.map((law) => law.year)),
    );
  });

  test("stateRatePct maximum is 50 in the advertised schema", async () => {
    const props = (BASE_INPUT_SCHEMA as Record<string, unknown>)
      .properties as Record<string, Record<string, unknown>>;
    expect(props.stateRatePct.maximum).toBe(50);
  });

  test("compareAges is 2–5 items in the advertised schema", async () => {
    const props = (BASE_INPUT_SCHEMA as Record<string, unknown>)
      .properties as Record<string, Record<string, unknown>>;
    expect(props.compareAges.minItems).toBe(2);
    expect(props.compareAges.maxItems).toBe(5);
  });

  test("medicareAgePrimary type and range agree between zod and the advertised schema", async () => {
    const props = (BASE_INPUT_SCHEMA as Record<string, unknown>)
      .properties as Record<string, Record<string, unknown>>;
    // Advertised side must stay an integer-or-null 0–120, matching
    // zod .int().min(0).max(120).nullable() (schema.ts) — a one-sided
    // future edit must fail here, not silently desync the schemas.
    expect(props.medicareAgePrimary.type).toEqual(["integer", "null"]);
    expect(props.medicareAgePrimary.minimum).toBe(0);
    expect(props.medicareAgePrimary.maximum).toBe(120);
  });

  test("the old advertised names appear nowhere in the schema", async () => {
    const props = schemaProps();
    for (const old of [
      "ssPrimaryAnnual",
      "ssPrimaryStartAge",
      "ssSpouseAnnual",
      "ssSpouseStartAge",
      "expectedReturnPct",
      "residenceState",
      "singleYear",
      "cash",
      "startYear",
      "inflationPct",
    ]) {
      expect(props).not.toContain(old);
    }
  });

  test("every guide entry's required/optional names are zod keys", async () => {
    const guide = await dispatchTool("retirement_describe_capabilities", {});
    if (!guide.ok) throw new Error(JSON.stringify(guide.error));
    const tools = (guide.results as Record<string, unknown>).tools as Array<{
      name: string;
      required: string[];
      optional: string[];
    }>;
    expect(tools).toHaveLength(9);
    for (const t of tools) {
      for (const field of [...t.required, ...t.optional]) {
        expect(zodKeys).toContain(field);
      }
    }
  });

  test("guide optional lists contain only inputs each tool prices (pass-3 S1)", async () => {
    // Priced sets, pinned: the sim engines read no tax inputs, the
    // tax-aware compare reads no strategy/volatility, the single-year
    // pricer reads no portfolio assumptions or retirementAge/endAge.
    // Sorted comparison — order in the list is not part of the contract.
    const sim = [
      "retirementAge",
      "endAge",
      "spouseAge",
      "stocksPct",
      "expectedRealReturnPct",
      "volatilityPct",
      "strategy",
      "minimumAnnualSpending",
      "socialSecurityAnnual",
      "socialSecurityStartAge",
      "spouseSocialSecurityAnnual",
      "spouseSocialSecurityStartAge",
    ];
    const compare = [
      ...sim.filter(
        (f) =>
          f !== "volatilityPct" &&
          f !== "strategy" &&
          f !== "minimumAnnualSpending",
      ),
      "filingStatus",
      "householdSize",
      "taxableBasisPct",
      "taxableDividendYieldPct",
      "taxableInterestYieldPct",
      "otherOrdinaryAnnual",
      "taxExemptInterestAnnual",
      "acaBenchmarkCouple",
      "acaBenchmarkSingle",
      "acaBenchmarkFamily",
      "healthPremiumAcaHouseholdAnnual",
      "healthPremiumAcaSingleAnnual",
      "healthPremiumMedicarePerPersonAnnual",
      "spendingIncludesHealthPremiums",
      "stateRatePct",
      "state",
      "comparisonScope",
      // Engine Review 5: the first-RMD deferral election + the
      // survivor scenario price in the march.
      "firstRmdDeferralPrimary",
      "firstRmdDeferralSpouse",
      "survivorEnabled",
      "survivorWho",
      "survivorDeathYear",
      "survivorClaimAge",
      // Core engine review 2026-11-21, S-4: the HSA owner
      // prices the §223(f)(4) age gate in the march.
      "hsaOwner",
      // Engine Review 6: explicitly supplied prior-year filed
      // returns price the IRMAA lookback.
      "priorYearMagi",
      // Engine Review C9 Build 2: the primary owner's Roth
      // composition prices Roth draws (contributions free,
      // conversions inside 5 years penalized, earnings income
      // unless qualified); absent prices $0 + the unknown flag.
      "rothIra",
      "rothEmployer",
      "rothContributionBasis",
      "rothConversionLots",
      "firstRothYear",
      "firstDesignatedRothYear",
    ];
    const taxYear = [
      "spouseAge",
      "filingStatus",
      "householdSize",
      "socialSecurityAnnual",
      "socialSecurityStartAge",
      "spouseSocialSecurityAnnual",
      "spouseSocialSecurityStartAge",
      "otherOrdinaryAnnual",
      "taxExemptInterestAnnual",
      "acaBenchmarkCouple",
      "acaBenchmarkSingle",
      "acaBenchmarkFamily",
      "healthPremiumAcaHouseholdAnnual",
      "healthPremiumAcaSingleAnnual",
      "healthPremiumMedicarePerPersonAnnual",
      "spendingIncludesHealthPremiums",
      "stateRatePct",
      "state",
      "taxYear",
      "interestAnnual",
      "ordinaryDividendsAnnual",
      "qualifiedDividendsAnnual",
      "conversionAnnual",
      "spendingDrawAnnual",
      "cashDrawAnnual",
      "rothDrawAnnual",
      "stockSoldAnnual",
      "stockBasisAnnual",
      "pretaxPriorYearEndAnnual",
      "pretaxSpousePriorYearEndAnnual",
      "rmdAlreadyReceivedAnnual",
      "primarySoleBeneficiaryOfSpouse",
      // Engine Review 5: the deferral election + carry price in
      // the single-year pricer.
      "firstRmdDeferralPrimary",
      "firstRmdDeferralSpouse",
      "firstRmdDeferredCarryPrimaryAnnual",
      "firstRmdDeferredCarrySpouseAnnual",
      // Engine Review C9 Build 2: the primary owner's Roth
      // composition prices the rothDrawAnnual (same ordering
      // as the march); absent prices $0 + the unknown flag.
      "rothIra",
      "rothEmployer",
      "rothContributionBasis",
      "rothConversionLots",
      "firstRothYear",
      "firstDesignatedRothYear",
    ];
    const expected: Record<string, string[]> = {
      retirement_calculate: sim.filter((f) => f !== "volatilityPct"),
      retirement_monte_carlo: [...sim, "mcRuns", "mcSeed"],
      retirement_max_spending: [
        ...sim.filter((f) => f !== "minimumAnnualSpending"),
        "mcSeed",
      ],
      retirement_compare_strategies: compare,
      retirement_roth_conversion: compare,
      // The dynamic tool prices the compare optionals EXCEPT
      // comparisonScope — it has no limited/full modes (it always
      // runs its own up-to-114-policy roll-forward), so a supplied
      // comparisonScope is reported ignored (pricedInputs.ts).
      retirement_dynamic_withdrawal: compare.filter(
        (f) => f !== "comparisonScope",
      ),
      retirement_work_years: [
        ...compare,
        "salaryAnnual",
        "employer401kAnnual",
        "employerHsaAnnual",
        "hsaCoverage",
        "hsaEligible",
        "medicareAgePrimary",
        "priorYearWagesAnnual",
        "compareAges",
      ],
      retirement_tax_year: taxYear,
      retirement_describe_capabilities: [],
    };
    const guide = await dispatchTool("retirement_describe_capabilities", {});
    if (!guide.ok) throw new Error(JSON.stringify(guide.error));
    const tools = (guide.results as Record<string, unknown>).tools as Array<{
      name: string;
      optional: string[];
    }>;
    for (const t of tools) {
      expect([...t.optional].sort()).toEqual([...expected[t.name]!].sort());
    }
  });

  test("every tool's example call normalizes ok:true", async () => {
    const guide = await dispatchTool("retirement_describe_capabilities", {});
    if (!guide.ok) throw new Error(JSON.stringify(guide.error));
    const tools = (guide.results as Record<string, unknown>).tools as Array<{
      name: string;
      exampleCall: Record<string, unknown>;
    }>;
    for (const t of tools) {
      if (t.name === "retirement_describe_capabilities") continue;
      const n = normalizeInputs(t.exampleCall);
      expect(n.ok).toBe(true);
      if (!n.ok) throw new Error(`${t.name} example failed: ${JSON.stringify(n.error)}`);
    }
  });
});

describe("canonical names land; old names are rejected", () => {
  test("socialSecurityAnnual / expectedRealReturnPct / state land with user provenance", async () => {
    const n = normalizeInputs(
      fictionalScenario({
        expectedRealReturnPct: 5,
        volatilityPct: 15,
        stocksPct: 90,
        strategy: "constant",
        state: "WA",
      }),
    );
    expect(n.ok).toBe(true);
    if (!n.ok) throw new Error("fixture failed");
    expect(n.scenario.ssPrimaryAnnual).toBe(36000);
    expect(n.scenario.ssSpouseAnnual).toBe(18000);
    expect(n.scenario.ssPrimaryStartAge).toBe(67);
    expect(n.scenario.expectedReturnPct).toBe(5);
    expect(n.scenario.strategy).toBe("constant");
    expect(n.scenario.residenceState).toBe("WA");
  });

  test("flat single-year fields land in the scenario", async () => {
    const n = normalizeInputs(
      fictionalScenario({
        interestAnnual: 1000,
        ordinaryDividendsAnnual: 5000,
        qualifiedDividendsAnnual: 3000,
        conversionAnnual: 20000,
        spendingDrawAnnual: 114000,
        cashDrawAnnual: 0,
        rothDrawAnnual: 0,
      }),
    );
    expect(n.ok).toBe(true);
    if (!n.ok) throw new Error("fixture failed");
    expect(n.scenario.singleYear).toEqual({
      interest: 1000,
      ordinaryDividends: 5000,
      qualifiedDividends: 3000,
      conversion: 20000,
      spendingDraw: 114000,
      cashDraw: 0,
      rothDraw: 0,
      // Engine Review C9, Build 2 (W3): the scenario's own
      // Roth composition — the fixture enters none, so the
      // balance rides through and every composition field
      // is null (not entered).
      rothBalance: 375000,
      rothIraBalance: null,
      rothEmployerBalance: null,
      rothContributionBasis: null,
      rothConversionLots: null,
      firstRothYear: null,
      firstDesignatedRothYear: null,
      stockSold: null,
      stockBasis: null,
      pretaxPriorYearEnd: null,
      pretaxSpousePriorYearEnd: null,
      rmdAlreadyReceived: null,
      primarySoleBeneficiaryOfSpouse: null,
      firstRmdDeferralPrimary: null,
      firstRmdDeferralSpouse: null,
      firstRmdDeferredCarryPrimary: null,
      firstRmdDeferredCarrySpouse: null,
    });
  });

  test("the new single-year fields land in the scenario, with provenance", async () => {
    const n = normalizeInputs(
      fictionalScenario({
        stockSoldAnnual: 20000,
        stockBasisAnnual: 12000,
        pretaxPriorYearEndAnnual: 500000,
        pretaxSpousePriorYearEndAnnual: 300000,
        rmdAlreadyReceivedAnnual: 5000,
        primarySoleBeneficiaryOfSpouse: true,
        // Engine Review 5: the first-RMD deferral election + carry.
        firstRmdDeferralPrimary: true,
        firstRmdDeferralSpouse: false,
        firstRmdDeferredCarryPrimaryAnnual: 8000,
        firstRmdDeferredCarrySpouseAnnual: 4000,
      }),
    );
    expect(n.ok).toBe(true);
    if (!n.ok) throw new Error("fixture failed");
    expect(n.scenario.singleYear.stockSold).toBe(20000);
    expect(n.scenario.singleYear.stockBasis).toBe(12000);
    expect(n.scenario.singleYear.pretaxPriorYearEnd).toBe(500000);
    expect(n.scenario.singleYear.pretaxSpousePriorYearEnd).toBe(300000);
    expect(n.scenario.singleYear.rmdAlreadyReceived).toBe(5000);
    expect(n.scenario.singleYear.primarySoleBeneficiaryOfSpouse).toBe(true);
    expect(n.scenario.singleYear.firstRmdDeferralPrimary).toBe(true);
    expect(n.scenario.singleYear.firstRmdDeferralSpouse).toBe(false);
    expect(n.scenario.singleYear.firstRmdDeferredCarryPrimary).toBe(8000);
    expect(n.scenario.singleYear.firstRmdDeferredCarrySpouse).toBe(4000);
    const byField = new Map(n.scenario.assumptions.map((a) => [a.field, a]));
    for (const field of [
      "singleYear.stockSold",
      "singleYear.stockBasis",
      "singleYear.pretaxPriorYearEnd",
      "singleYear.pretaxSpousePriorYearEnd",
      "singleYear.rmdAlreadyReceived",
      "singleYear.primarySoleBeneficiaryOfSpouse",
      "singleYear.firstRmdDeferralPrimary",
      "singleYear.firstRmdDeferralSpouse",
      "singleYear.firstRmdDeferredCarryPrimary",
      "singleYear.firstRmdDeferredCarrySpouse",
    ]) {
      expect(byField.get(field)?.provenance).toBe("user");
    }
    // Omitted, the same fields read null with assumption provenance.
    const omitted = normalizeInputs(fictionalScenario({}));
    expect(omitted.ok).toBe(true);
    if (!omitted.ok) throw new Error("fixture failed");
    const byFieldOmitted = new Map(
      omitted.scenario.assumptions.map((a) => [a.field, a]),
    );
    for (const field of [
      "singleYear.stockSold",
      "singleYear.stockBasis",
      "singleYear.pretaxPriorYearEnd",
      "singleYear.pretaxSpousePriorYearEnd",
      "singleYear.rmdAlreadyReceived",
      "singleYear.primarySoleBeneficiaryOfSpouse",
    ]) {
      expect(byFieldOmitted.get(field)?.provenance).toBe("assumption");
      expect(byFieldOmitted.get(field)?.value).toBeNull();
    }
  });

  test("old advertised names are rejected, not honored", async () => {
    // The strict schema rejects unrecognized fields outright — the
    // old advertised names are no longer silently stripped (that
    // stripping is the SHOULD-1 defect: a caller under the old name
    // priced a plan with no Social Security and the default return).
    const raw = {
      pretax: 1250000,
      taxable: 2100000,
      roth: 375000,
      hsa: 62000,
      monthlySpending: 9500,
      currentAge: 54,
      spouseAge: 52,
      retirementAge: 58,
      endAge: 95,
      taxYear: 2026,
      ssPrimaryAnnual: 36000,
      ssPrimaryStartAge: 67,
      expectedReturnPct: 9,
    };
    const n = normalizeInputs(raw);
    expect(n.ok).toBe(false);
    if (n.ok) throw new Error("old names should not normalize");
    expect(n.error.error.code).toBe("invalid_input");
    for (const old of [
      "ssPrimaryAnnual",
      "ssPrimaryStartAge",
      "expectedReturnPct",
    ]) {
      expect(n.error.error.message).toContain(old);
    }
  });

  test("taxYear 2027 is invalid_input, not a silent clamp", async () => {
    const n = normalizeInputs(fictionalScenario({ taxYear: 2027 }));
    expect(n.ok).toBe(false);
    if (n.ok) throw new Error("2027 should not normalize");
    expect(n.error.error.code).toBe("invalid_input");
  });
});

describe("describeCapabilities reports the derived law year", () => {
  test("envelope + engine block use latestTaxLawYear() and the full table", async () => {
    const guide = await dispatchTool("retirement_describe_capabilities", {});
    if (!guide.ok) throw new Error(JSON.stringify(guide.error));
    expect(guide.taxLawYear).toBe(latestTaxLawYear());
    const engine = (guide.results as Record<string, unknown>)
      .engine as Record<string, unknown>;
    expect(engine.taxLawYear).toBe(latestTaxLawYear());
    expect(engine.lawYears).toEqual(TAX_LAW_YEARS.map((law) => law.year));
  });
});
