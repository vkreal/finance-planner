// Core engine review 2026-11-21 — SHOULD/gap batch:
// S-4 (HSA owner age), S-5 (gift tier-basis), S-6 (funding
// residue diagnostic), S-2 (harvest tax-delta diagnostic +
// residual settlement), gap (a) (runRothCompare replay
// payload). Gap (b) lives in the adapter's
// strategy-comparison.test.ts.
//
// STANDARD: every expected figure is hand-computed in the
// test itself (plain arithmetic on literals) or pinned from
// a probe run whose derivation the test states. All
// household figures are the shared fictional sample
// household (server/src/sampleHousehold.ts): pre-tax
// $1,500,000, taxable $2,000,000 at 60% basis, Roth
// $400,000, HSA $75,000, spending $180,000/yr, MFJ
// household of 4, birth years 1968/1970, Social Security
// $48,000/$30,000 at 67, heir rate 24%.
//
// Run per-file (whole-suite bun test in one process OOMs
// on this VM):
// bun test server/src/reviewCoreShouldsBatch.test.ts

import { describe, test, expect } from "bun:test";
import {
  harvestResidualSettlement,
  simulateRothPlan,
  ROTH_COMPARE_STRATEGIES,
  type RothPlanResult,
} from "./taxEngine";
import {
  assessCandidateIntegrity,
  buildRothFunding,
  fundingResidueDiagnostic,
  replayRothCompare,
  resolvePlanBalances,
  runRothCompare,
} from "./rothOptimizer";
import { samplePlanInputs } from "./sampleHousehold";
import {
  sampleCompareBase,
  FILL_12_CEILINGS,
} from "./hardening/sensCompareBase";

const DO_NOTHING = ROTH_COMPARE_STRATEGIES[0]!;

// --- S-4: HSA owner age ----------------------------------------
// The forced-HSA-leg shape (reviewC9Build4.test.ts): $10,000
// pre-tax / taxable / Roth balances beside the sample HSA, a
// large entered sale gain in the named year, so the year's
// tax bill forces an HSA draw that pays tax. The §223(f)(4)
// 20% additional tax then turns on the age gate alone.

describe("S-4 hsaOwner age gate", () => {
  test("primary under 65, spouse over: owner=spouse drops the additional tax; absent/null/primary keep it", () => {
    // Primary born 1968 (62 in 2030), spouse born 1964 (66
    // in 2030); $200,000 gain at primary age 62.
    const shape = {
      pretaxStart: 10_000,
      taxableStart: 10_000,
      rothStart: 10_000,
      saleGainAge: 62,
      saleGainAmount: 200_000,
      birthYearSpouse: 1964,
    };
    const year2030 = (hsaOwner?: "primary" | "spouse" | null) =>
      simulateRothPlan(samplePlanInputs({ ...shape, hsaOwner }), DO_NOTHING)
        .years.find((y) => y.year === 2030)!;

    const absent = year2030(undefined);
    const nul = year2030(null);
    const primary = year2030("primary");
    const spouse = year2030("spouse");

    // Legacy gate (primary, 62): the draw is grossed up for
    // the 20% additional tax — penalty is 20% of the draw.
    expect(absent.funding.hsaDraw).toBe(2279.07);
    expect(absent.penalty).toBe(455.82);
    expect(Math.abs(absent.penalty - 0.2 * absent.funding.hsaDraw)).toBeLessThan(0.02);
    // Absent, null, and "primary" price identically.
    expect(nul.funding.hsaDraw).toBe(absent.funding.hsaDraw);
    expect(nul.penalty).toBe(absent.penalty);
    expect(primary.funding.hsaDraw).toBe(absent.funding.hsaDraw);
    expect(primary.penalty).toBe(absent.penalty);
    // Owner=spouse (66): no additional tax, smaller draw.
    expect(spouse.penalty).toBe(0);
    expect(spouse.funding.hsaDraw).toBe(1823.26);
    expect(spouse.funding.hsaDraw).toBeLessThan(absent.funding.hsaDraw);
    expect(absent.unpaidTax).toBe(0);
    expect(spouse.unpaidTax).toBe(0);
  });

  test("primary over 65, spouse under: owner=spouse adds the additional tax the legacy gate misses", () => {
    // Primary born 1968 (66 in 2034), spouse born 1970 (64
    // in 2034); an outsized gain at 66 exhausts the HSA leg
    // either way, so the draw is identical and the 20%
    // additional tax lands in penalty + unpaidTax.
    const shape = {
      pretaxStart: 10_000,
      taxableStart: 10_000,
      rothStart: 10_000,
      saleGainAge: 66,
      saleGainAmount: 20_000_000,
    };
    const year2034 = (hsaOwner?: "primary" | "spouse" | null) =>
      simulateRothPlan(samplePlanInputs({ ...shape, hsaOwner }), DO_NOTHING)
        .years.find((y) => y.year === 2034)!;

    const absent = year2034(undefined);
    const spouse = year2034("spouse");
    expect(absent.penalty).toBe(0);
    expect(spouse.funding.hsaDraw).toBe(absent.funding.hsaDraw);
    expect(spouse.penalty).toBe(22161.83);
    expect(Math.abs(spouse.penalty - 0.2 * spouse.funding.hsaDraw)).toBeLessThan(0.02);
    // The additional tax is unpaid, not absorbed: unpaidTax
    // rises by exactly the penalty.
    expect(spouse.unpaidTax - absent.unpaidTax).toBeCloseTo(spouse.penalty, 2);
  });
});

// --- S-5: gift tier-basis --------------------------------------
// Tiers mode with giftOutflowBasis: total basis removed
// equals the parcel basis exactly (clamped to total basis),
// except a gift removing the entire pool takes all basis.
// Forced excess-over-post-removal-balance removals are
// prioritized but capped at the parcel basis. Zero yields /
// spending / return isolate the gift year: the year-end
// ledger is the gift arithmetic alone.

describe("S-5 gift basis removal in tiers mode", () => {
  const noFlow = {
    taxableDividendYieldPct: 0,
    taxableInterestYieldPct: 0,
    annualSpending: 0,
    expectedReturnPct: 0,
  };
  // Pool $100,000: an underwater tier ($50,000 balance,
  // $84,000 basis) beside a low-basis tier ($50,000 /
  // $10,000). Total basis $94,000.
  const underwater = {
    taxableStart: 100_000,
    taxableBasisPct: 94,
    taxableTierLedger: [
      { bal: 50_000, basis: 84_000 },
      { bal: 50_000, basis: 10_000 },
    ],
    ...noFlow,
  };

  test("forced removal is capped at the parcel basis: exactly the parcel leaves", () => {
    // Gift $50,000 at 58 with $5,000 parcel basis. Balances
    // halve pro-rata ($25,000 each); the underwater tier's
    // basis ($84,000) exceeds its post-removal balance by
    // $59,000 — pre-S-5 that whole $59,000 was forced out
    // on top of the parcel. Now the forced removal is
    // capped at the $5,000 parcel: total basis $94,000 −
    // $5,000 = $89,000, all of it from the underwater tier.
    const y = simulateRothPlan(
      samplePlanInputs({
        ...underwater,
        giftOutflowAge: 58,
        giftOutflowAmount: 50_000,
        giftOutflowBasis: 5_000,
      }),
      DO_NOTHING,
    ).years[0]!;
    expect(y.detail.taxableBasisDollars).toBe(89_000);
    expect(y.detail.tiersEnd).toEqual([
      { bal: 25_000, basis: 79_000, cash: true },
      { bal: 25_000, basis: 10_000, cash: false },
    ]);
    expect(y.taxableEnd).toBe(50_000);
  });

  test("a larger parcel still removes exactly the parcel, forced tier first", () => {
    const y = simulateRothPlan(
      samplePlanInputs({
        ...underwater,
        giftOutflowAge: 58,
        giftOutflowAmount: 50_000,
        giftOutflowBasis: 20_000,
      }),
      DO_NOTHING,
    ).years[0]!;
    expect(y.detail.taxableBasisDollars).toBe(74_000);
    expect(y.detail.tiersEnd![0]!.basis).toBe(64_000);
    expect(y.detail.tiersEnd![1]!.basis).toBe(10_000);
  });

  test("forced need above the parcel allocates proportionally across forced tiers", () => {
    // Both tiers underwater: $50,000/$84,000 and
    // $50,000/$60,000 (total basis $144,000). Gift $50,000,
    // parcel $7,000. Post-removal balances $25,000 each;
    // forced needs $59,000 + $35,000 = $94,000 > $7,000, so
    // the parcel splits 59:35.
    const y = simulateRothPlan(
      samplePlanInputs({
        taxableStart: 100_000,
        taxableBasisPct: 144,
        taxableTierLedger: [
          { bal: 50_000, basis: 84_000 },
          { bal: 50_000, basis: 60_000 },
        ],
        giftOutflowAge: 58,
        giftOutflowAmount: 50_000,
        giftOutflowBasis: 7_000,
        ...noFlow,
      }),
      DO_NOTHING,
    ).years[0]!;
    expect(y.detail.taxableBasisDollars).toBe(137_000);
    expect(y.detail.tiersEnd![0]!.basis).toBeCloseTo(84_000 - 7000 * (59 / 94), 2);
    expect(y.detail.tiersEnd![1]!.basis).toBeCloseTo(60_000 - 7000 * (35 / 94), 2);
    for (const t of y.detail.tiersEnd ?? []) expect(t.basis).toBeGreaterThanOrEqual(0);
  });

  test("a gift removing the entire pool takes all basis with it (tiers and single-pool)", () => {
    const tiers = simulateRothPlan(
      samplePlanInputs({
        ...underwater,
        giftOutflowAge: 58,
        giftOutflowAmount: 100_000,
        giftOutflowBasis: 5_000,
      }),
      DO_NOTHING,
    ).years[0]!;
    expect(tiers.taxableEnd).toBe(0);
    expect(tiers.detail.taxableBasisDollars).toBe(0);

    // Single pool at 90% basis: pre-S-5 only the $5,000
    // parcel left, stranding $85,000 of basis on a $0 pool.
    const single = simulateRothPlan(
      samplePlanInputs({
        taxableStart: 100_000,
        taxableBasisPct: 90,
        giftOutflowAge: 58,
        giftOutflowAmount: 100_000,
        giftOutflowBasis: 5_000,
        ...noFlow,
      }),
      DO_NOTHING,
    ).years[0]!;
    expect(single.taxableEnd).toBe(0);
    expect(single.detail.taxableBasisDollars).toBe(0);

    // A partial single-pool gift still removes exactly the
    // parcel: $90,000 − $5,000 = $85,000.
    const partial = simulateRothPlan(
      samplePlanInputs({
        taxableStart: 100_000,
        taxableBasisPct: 90,
        giftOutflowAge: 58,
        giftOutflowAmount: 50_000,
        giftOutflowBasis: 5_000,
        ...noFlow,
      }),
      DO_NOTHING,
    ).years[0]!;
    expect(partial.detail.taxableBasisDollars).toBe(85_000);
    expect(partial.taxableEnd).toBe(50_000);
  });
});

// --- S-6: funding residue diagnostic ---------------------------

describe("S-6 funding residue", () => {
  test("fundingResidueDiagnostic fabrications: zero, within tolerance, tie, beyond tolerance", () => {
    const sources = [
      { key: "pretaxCents", cents: 100_00 },
      { key: "taxableCents", cents: 300_00 },
      { key: "rothCents", cents: 300_00 },
    ];
    expect(fundingResidueDiagnostic(0, sources)).toEqual({
      residueCents: 0,
      reconciledInto: null,
    });
    // Largest source absorbs; first wins a tie.
    expect(fundingResidueDiagnostic(7, sources)).toEqual({
      residueCents: 7,
      reconciledInto: "taxableCents",
    });
    expect(fundingResidueDiagnostic(-10, sources).reconciledInto).toBe("taxableCents");
    // Beyond the 10¢ reconciliation tolerance: surfaced,
    // not reconciled.
    expect(fundingResidueDiagnostic(11, sources)).toEqual({
      residueCents: 11,
      reconciledInto: null,
    });
    expect(fundingResidueDiagnostic(-25, sources).reconciledInto).toBeNull();
    expect(fundingResidueDiagnostic(5, []).reconciledInto).toBeNull();
  });

  test("funding rows carry the diagnostic and the cash identity still closes exactly", () => {
    const rows = buildRothFunding(samplePlanInputs(), DO_NOTHING);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(typeof r.fundingResidueCents).toBe("number");
      if (r.fundingResidueReconciledInto != null) {
        expect(r.fundingResidueCents).not.toBe(0);
        expect(Math.abs(r.fundingResidueCents)).toBeLessThanOrEqual(10);
      }
      if (Math.abs(r.fundingResidueCents) > 10) {
        expect(r.fundingResidueReconciledInto).toBeNull();
      }
      // Identity: need = sources + shortfall + unpaid, to
      // the cent, after any reconciliation (the thirteen
      // source fields of the funding waterfall).
      const sources =
        r.ssCents + r.rmdCents + r.otherIncomeCents + r.taxExemptCents +
        r.interestYieldCents + r.dividendYieldCents + r.pretaxDrawCents +
        r.taxableSoldForSpendingCents + r.taxableSoldForTaxCents +
        r.cashSpendCents + r.rothDrawCents + r.hsaDrawCents +
        r.salarySurplusCents;
      expect(
        r.totalNeedCents - sources - r.spendShortfallCents - r.unpaidTaxCents,
      ).toBe(0);
    }
  });
});

// --- S-2: harvest tax-delta diagnostic + settlement ------------

describe("S-2 harvest residual", () => {
  test("harvestResidualSettlement: tolerance, positive joins unpaid, negative offsets then refunds", () => {
    // Within 1¢: pre-S-2 accounting (chain unpaid only).
    expect(harvestResidualSettlement(0.01, 5)).toEqual({
      unpaidTaxAdd: 5,
      refundCredit: 0,
    });
    expect(harvestResidualSettlement(-0.01, 0)).toEqual({
      unpaidTaxAdd: 0,
      refundCredit: 0,
    });
    // Positive residual >1¢: underpaid priced tax joins
    // unpaidTax on top of the chain's own unpaid.
    expect(harvestResidualSettlement(12.34, 5)).toEqual({
      unpaidTaxAdd: 17.34,
      refundCredit: 0,
    });
    // Negative residual first offsets the chain's unpaid…
    expect(harvestResidualSettlement(-3, 5)).toEqual({
      unpaidTaxAdd: 2,
      refundCredit: 0,
    });
    // …and any excess is a refund credit, never vanished.
    expect(harvestResidualSettlement(-8, 5)).toEqual({
      unpaidTaxAdd: 0,
      refundCredit: 3,
    });
    expect(harvestResidualSettlement(-8, 0)).toEqual({
      unpaidTaxAdd: 0,
      refundCredit: 8,
    });
  });

  test("normal harvest years converge with residual at most 1¢", () => {
    // Do Nothing + gains harvest on the sample household
    // retiring at 65: harvest years in the late 2030s price
    // a real tax delta and the fixed point converges.
    const strat = { ...DO_NOTHING, gainsHarvest: true };
    const res = simulateRothPlan(
      samplePlanInputs({ retirementAge: 65 }),
      strat,
    );
    const iterated = res.years.filter((y) => y.harvestTaxIterations > 0);
    expect(iterated.length).toBeGreaterThan(0);
    for (const y of res.years) {
      expect(Math.abs(y.harvestTaxResidualCents)).toBeLessThanOrEqual(1);
      expect(y.harvestTaxConverged).toBe(true);
      expect(["converged", "no-tax-delta"]).toContain(y.harvestTaxStopReason);
    }
    for (const y of iterated) {
      expect(y.harvestTaxStopReason).toBe("converged");
      expect(y.gainsHarvested).toBeGreaterThan(0);
    }
  });

  test("integrity does not crown a >tolerance harvest residual as clean", () => {
    const fake = (residualCents: number): RothPlanResult =>
      ({
        years: [
          {
            year: 2035,
            settlementConverged: true,
            settlementMismatchCents: {
              gains: 0,
              pretax: 0,
              roth: 0,
              hsa: 0,
              acaCredit: 0,
            },
            ceilingBreached: false,
            conversion: 0,
            spendShortfall: 0,
            harvestTaxResidualCents: residualCents,
            harvestTaxConverged: residualCents === 0,
            harvestTaxIterations: 8,
            harvestTaxStopReason:
              residualCents === 0 ? "converged" : "iteration-limit",
          },
        ],
        lifetimeUnpaidTax: 0,
      }) as unknown as RothPlanResult;

    const clean = assessCandidateIntegrity(fake(0));
    expect(clean.maxHarvestTaxResidualCents).toBe(0);
    expect(clean.reasons.join(" ")).not.toContain("harvest");

    const dirty = assessCandidateIntegrity(fake(50));
    expect(dirty.maxHarvestTaxResidualCents).toBe(50);
    expect(dirty.status).toBe("invalid");
    expect(dirty.reasons.join(" ")).toContain("harvest");
    expect(dirty.reasons.join(" ")).toContain("2035");
  });
});

// --- Gap (a): replay payload -----------------------------------

describe("gap (a) runRothCompare replay payload", () => {
  test("JSON round-tripped payload reprices exactly after the originals are mutated", () => {
    const base = sampleCompareBase();
    const scenarios = [
      { name: "Do Nothing", overrides: { ceilings: null } },
      { name: "Fill 12%", overrides: { ceilings: FILL_12_CEILINGS } },
    ];
    const actuals = {
      taxReturnInterestCents: 123_00,
      taxReturnQualifiedDividendsCents: 456_00,
      taxReturnOrdinaryDividendsCents: 789_00,
      taxReturnYear: 2025,
    };
    const result = runRothCompare(
      base,
      scenarios,
      2026,
      "Do Nothing",
      actuals,
      // Contract 166: the SHOULD/gap batch bump (hsaOwner
      // is a required writer key — see actions.ts).
      { apiContractVersion: 166, engineVersion: "engine-3" },
    );
    expect(result.ok).toBe(true);
    const payload = result.replayPayload;
    expect(payload.payloadVersion).toBe(1);
    expect(payload.baselineName).toBe("Do Nothing");
    expect(payload.startYear).toBe(2026);
    expect(payload.taxReturnActuals).toEqual(actuals);
    expect(payload.provenance.apiContractVersion).toBe(166);
    expect(payload.provenance.engineVersion).toBe("engine-3");
    expect(typeof payload.provenance.lawYear).toBe("number");
    expect(payload.effectiveInputs.map((e) => e.name)).toEqual([
      "Do Nothing",
      "Fill 12%",
    ]);

    // Serialize, then mutate every original the payload was
    // built from: the payload must not move.
    const wire = JSON.stringify(payload);
    base.annualSpendingCents = 1;
    base.pretaxCents = 1;
    scenarios[1]!.overrides.ceilings = null;
    actuals.taxReturnInterestCents = 999_00;
    expect(JSON.stringify(payload)).toBe(wire);

    // Matching expected stamps: exact reprice, and the
    // returned payload is identical (idempotent).
    const replayed = replayRothCompare(JSON.parse(wire), {
      apiContractVersion: 166,
      engineVersion: "engine-3",
    });
    expect(replayed.ok).toBe(true);
    expect(replayed.winnerByNetCost).toBe(result.winnerByNetCost);
    expect(replayed.winnerByEndingWealth).toBe(result.winnerByEndingWealth);
    expect(replayed.scenarios.length).toBe(result.scenarios.length);
    for (let i = 0; i < result.scenarios.length; i++) {
      const a = result.scenarios[i]!;
      const b = replayed.scenarios[i]!;
      expect(b.name).toBe(a.name);
      expect(b.netCostCents).toBe(a.netCostCents);
      expect(b.endingAfterTaxWealthCents).toBe(a.endingAfterTaxWealthCents);
      expect(b.totalTaxCents).toBe(a.totalTaxCents);
      expect(b.acaCreditCents).toBe(a.acaCreditCents);
      expect(b.irmaaCents).toBe(a.irmaaCents);
      expect(b.deltaNetCostCents).toBe(a.deltaNetCostCents);
      expect(b.years).toEqual(a.years);
    }
    // The replay itself carries a payload (idempotent).
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
  });

  test("doctored law stamps are refused without pricing, payload carried", () => {
    const result = runRothCompare(
      sampleCompareBase(),
      [{ name: "Do Nothing", overrides: { ceilings: null } }],
      2026,
      "Do Nothing",
      null,
      { apiContractVersion: 166, engineVersion: "engine-3" },
    );
    expect(result.ok).toBe(true);
    const doctoredYear = JSON.parse(JSON.stringify(result.replayPayload));
    doctoredYear.provenance.lawYear += 1;
    const refusedYear = replayRothCompare(doctoredYear, {
      apiContractVersion: 166,
      engineVersion: "engine-3",
    });
    expect(refusedYear.ok).toBe(false);
    expect(refusedYear.scenarios).toEqual([]);
    expect(refusedYear.winnerByNetCost).toBeNull();
    expect(refusedYear.reason).toContain("law stamps");
    expect(refusedYear.reason).toContain(String(doctoredYear.provenance.lawYear));
    // Carried unchanged, not restamped.
    expect(JSON.stringify(refusedYear.replayPayload)).toBe(
      JSON.stringify(doctoredYear),
    );

    const doctoredYears = JSON.parse(JSON.stringify(result.replayPayload));
    doctoredYears.provenance.lawYearsAvailable = [
      ...doctoredYears.provenance.lawYearsAvailable,
      2099,
    ];
    const refusedYears = replayRothCompare(doctoredYears);
    expect(refusedYears.ok).toBe(false);
    expect(refusedYears.scenarios).toEqual([]);
    expect(refusedYears.reason).toContain("lawYearsAvailable");
    expect(JSON.stringify(refusedYears.replayPayload)).toBe(
      JSON.stringify(doctoredYears),
    );
  });

  test("expected-stamp mismatch is refused without pricing, payload carried", () => {
    const result = runRothCompare(
      sampleCompareBase(),
      [{ name: "Do Nothing", overrides: { ceilings: null } }],
      2026,
      "Do Nothing",
      null,
      { apiContractVersion: 166, engineVersion: "engine-3" },
    );
    const wire = JSON.stringify(result.replayPayload);
    for (const expected of [
      { apiContractVersion: 165, engineVersion: "engine-3" },
      { apiContractVersion: 166, engineVersion: "engine-2" },
    ]) {
      const refused = replayRothCompare(JSON.parse(wire), expected);
      expect(refused.ok).toBe(false);
      expect(refused.scenarios).toEqual([]);
      expect(refused.reason).toContain("contract/engine stamps");
      expect(JSON.stringify(refused.replayPayload)).toBe(wire);
    }
  });

  test("no expected stamps: exact figures, contract/engine restamped null", () => {
    const result = runRothCompare(
      sampleCompareBase(),
      [{ name: "Do Nothing", overrides: { ceilings: null } }],
      2026,
      "Do Nothing",
      null,
      { apiContractVersion: 166, engineVersion: "engine-3" },
    );
    const replayed = replayRothCompare(
      JSON.parse(JSON.stringify(result.replayPayload)),
    );
    expect(replayed.ok).toBe(true);
    expect(replayed.scenarios[0]!.netCostCents).toBe(
      result.scenarios[0]!.netCostCents,
    );
    expect(replayed.scenarios[0]!.years).toEqual(result.scenarios[0]!.years);
    // Old stamps are not laundered onto the new pricing;
    // the validated law stamps stay.
    expect(replayed.replayPayload.provenance.apiContractVersion).toBeNull();
    expect(replayed.replayPayload.provenance.engineVersion).toBeNull();
    expect(replayed.replayPayload.provenance.lawYear).toBe(
      result.replayPayload.provenance.lawYear,
    );
    expect(replayed.replayPayload.provenance.lawYearsAvailable).toEqual(
      result.replayPayload.provenance.lawYearsAvailable,
    );
  });

  test("a refused compare still carries a payload", () => {
    const result = runRothCompare(sampleCompareBase(), [], 2026, "Do Nothing");
    expect(result.ok).toBe(false);
    expect(result.replayPayload.payloadVersion).toBe(1);
    expect(result.replayPayload.scenarios).toEqual([]);
  });

  // Review pass 2, SHOULD-1: the payload is caller-held
  // persisted data — a doctored shape refuses in the same
  // ok:false shape, nothing priced, instead of throwing on
  // a stamp read or pricing an unvalidated record.
  test("doctored payloadVersion is refused without pricing, payload carried", () => {
    const result = runRothCompare(
      sampleCompareBase(),
      [{ name: "Do Nothing", overrides: { ceilings: null } }],
      2026,
      "Do Nothing",
      null,
      { apiContractVersion: 166, engineVersion: "engine-3" },
    );
    expect(result.ok).toBe(true);
    for (const doctoredVersion of [2, "1", null]) {
      const doctored = JSON.parse(JSON.stringify(result.replayPayload));
      doctored.payloadVersion = doctoredVersion;
      const refused = replayRothCompare(doctored, {
        apiContractVersion: 166,
        engineVersion: "engine-3",
      });
      expect(refused.ok).toBe(false);
      expect(refused.scenarios).toEqual([]);
      expect(refused.winnerByNetCost).toBeNull();
      expect(refused.reason).toContain("payloadVersion");
      expect(refused.reason).toContain("Nothing was priced");
      // Carried unchanged, not restamped.
      expect(JSON.stringify(refused.replayPayload)).toBe(
        JSON.stringify(doctored),
      );
    }
  });

  test("missing or malformed provenance is refused without pricing, payload carried", () => {
    const result = runRothCompare(
      sampleCompareBase(),
      [{ name: "Do Nothing", overrides: { ceilings: null } }],
      2026,
      "Do Nothing",
      null,
      { apiContractVersion: 166, engineVersion: "engine-3" },
    );
    expect(result.ok).toBe(true);
    const doctoredShapes: ((p: Record<string, unknown>) => void)[] = [
      (p) => {
        delete p.provenance;
      },
      (p) => {
        p.provenance = null;
      },
      (p) => {
        (p.provenance as Record<string, unknown>).lawYearsAvailable =
          "2026";
      },
      (p) => {
        delete (p.provenance as Record<string, unknown>).lawYear;
      },
    ];
    for (const doctor of doctoredShapes) {
      const doctored = JSON.parse(JSON.stringify(result.replayPayload));
      doctor(doctored);
      const refused = replayRothCompare(doctored);
      expect(refused.ok).toBe(false);
      expect(refused.scenarios).toEqual([]);
      expect(refused.winnerByNetCost).toBeNull();
      expect(refused.reason).toContain("provenance");
      expect(refused.reason).toContain("Nothing was priced");
      expect(JSON.stringify(refused.replayPayload)).toBe(
        JSON.stringify(doctored),
      );
    }
  });

  test("a null or non-object payload is refused without pricing", () => {
    for (const garbage of [null, undefined, "payload", 1, []]) {
      const refused = replayRothCompare(
        garbage as unknown as Parameters<typeof replayRothCompare>[0],
      );
      expect(refused.ok).toBe(false);
      expect(refused.scenarios).toEqual([]);
      expect(refused.winnerByNetCost).toBeNull();
      expect(refused.reason).toContain("not an object");
      expect(refused.reason).toContain("Nothing was priced");
    }
    // No valid payload exists to carry: a non-object payload
    // carries the sanitized placeholder, never a raw clone
    // of itself (review pass 5, SHOULD-2).
    const refusedNull = replayRothCompare(
      null as unknown as Parameters<typeof replayRothCompare>[0],
    );
    expect(refusedNull.reason).toContain("sanitized placeholder");
    expect(refusedNull.replayPayload.payloadVersion).toBe(1);
    expect(refusedNull.replayPayload.scenarios).toEqual([]);
    expect(() => JSON.stringify(refusedNull)).not.toThrow();
  });

  // Review pass 3, SHOULD-1: the FULL payload shape is
  // validated before pricing — every defect below threw or
  // priced garbage before the fix (a missing startYear
  // priced a march from an undefined year). Each refuses
  // ok:false, nothing priced, the reason naming the defect,
  // the payload carried unchanged.
  test("every shape defect is refused without pricing, reason naming it", () => {
    const result = runRothCompare(
      sampleCompareBase(),
      [{ name: "Do Nothing", overrides: { ceilings: null } }],
      2026,
      "Do Nothing",
      null,
      { apiContractVersion: 166, engineVersion: "engine-3" },
    );
    expect(result.ok).toBe(true);
    const defects: {
      label: string;
      doctor: (p: Record<string, unknown>) => void;
      reasonPart: string;
    }[] = [
      { label: "missing base", doctor: (p) => { delete p.base; }, reasonPart: "base" },
      { label: "null base", doctor: (p) => { p.base = null; }, reasonPart: "base" },
      { label: "array base", doctor: (p) => { p.base = []; }, reasonPart: "base" },
      { label: "missing scenarios", doctor: (p) => { delete p.scenarios; }, reasonPart: "scenarios" },
      { label: "scenarios not array", doctor: (p) => { p.scenarios = {}; }, reasonPart: "scenarios" },
      { label: "scenario not object", doctor: (p) => { p.scenarios = ["Do Nothing"]; }, reasonPart: "scenarios[0]" },
      { label: "scenario missing name", doctor: (p) => { delete (p.scenarios as Record<string, unknown>[])[0]!.name; }, reasonPart: "scenarios[0].name" },
      { label: "scenario name not string", doctor: (p) => { (p.scenarios as Record<string, unknown>[])[0]!.name = 5; }, reasonPart: "scenarios[0].name" },
      { label: "scenario missing overrides", doctor: (p) => { delete (p.scenarios as Record<string, unknown>[])[0]!.overrides; }, reasonPart: "scenarios[0].overrides" },
      { label: "scenario overrides null", doctor: (p) => { (p.scenarios as Record<string, unknown>[])[0]!.overrides = null; }, reasonPart: "scenarios[0].overrides" },
      { label: "baselineName number", doctor: (p) => { p.baselineName = 5; }, reasonPart: "baselineName" },
      { label: "baselineName missing", doctor: (p) => { delete p.baselineName; }, reasonPart: "baselineName" },
      { label: "startYear missing", doctor: (p) => { delete p.startYear; }, reasonPart: "startYear" },
      { label: "startYear string", doctor: (p) => { p.startYear = "2026"; }, reasonPart: "startYear" },
      { label: "startYear NaN", doctor: (p) => { p.startYear = Number.NaN; }, reasonPart: "startYear" },
      { label: "startYear infinite", doctor: (p) => { p.startYear = Number.POSITIVE_INFINITY; }, reasonPart: "startYear" },
      { label: "taxReturnActuals string", doctor: (p) => { p.taxReturnActuals = "garbage"; }, reasonPart: "taxReturnActuals" },
      { label: "taxReturnActuals missing", doctor: (p) => { delete p.taxReturnActuals; }, reasonPart: "taxReturnActuals" },
      { label: "provenance apiContractVersion NaN", doctor: (p) => { (p.provenance as Record<string, unknown>).apiContractVersion = Number.NaN; }, reasonPart: "provenance" },
      { label: "provenance lawYear NaN", doctor: (p) => { (p.provenance as Record<string, unknown>).lawYear = Number.NaN; }, reasonPart: "provenance" },
      { label: "provenance lawYearsAvailable NaN entry", doctor: (p) => { (p.provenance as Record<string, unknown>).lawYearsAvailable = [2025, Number.NaN]; }, reasonPart: "provenance" },
    ];
    for (const { label, doctor, reasonPart } of defects) {
      const doctored = JSON.parse(JSON.stringify(result.replayPayload));
      doctor(doctored);
      const refused = replayRothCompare(doctored);
      expect(refused.ok, label).toBe(false);
      expect(refused.scenarios, label).toEqual([]);
      expect(refused.winnerByNetCost, label).toBeNull();
      expect(refused.reason, label).toContain(reasonPart);
      expect(refused.reason, label).toContain("Nothing was priced");
      // A plain-JSON shape defect is carried unchanged; a
      // NaN/Infinity value is not plain JSON data, so those
      // refusals carry the sanitized placeholder instead
      // (review pass 5, SHOULD-2). Either way the refusal
      // itself serializes.
      if (label.includes("NaN") || label.includes("infinite")) {
        expect(refused.reason, label).toContain("sanitized placeholder");
        expect(refused.replayPayload.scenarios, label).toEqual([]);
      } else {
        expect(JSON.stringify(refused.replayPayload), label).toBe(
          JSON.stringify(doctored),
        );
      }
      expect(() => JSON.stringify(refused), label).not.toThrow();
    }
  });

  // Review pass 3, NICE-1 (clone-first since review pass 4):
  // a circular payload refuses as non-JSON before any stamp
  // is read, and the refusal itself stays serializable —
  // replayPayload carries a sanitized placeholder and the
  // reason says so.
  test("a circular refused payload serializes through a placeholder", () => {
    const result = runRothCompare(
      sampleCompareBase(),
      [{ name: "Do Nothing", overrides: { ceilings: null } }],
      2026,
      "Do Nothing",
      null,
      { apiContractVersion: 166, engineVersion: "engine-3" },
    );
    expect(result.ok).toBe(true);
    const circular = JSON.parse(JSON.stringify(result.replayPayload));
    circular.provenance.lawYear += 1;
    circular.self = circular;
    const refused = replayRothCompare(circular);
    expect(refused.ok).toBe(false);
    expect(refused.scenarios).toEqual([]);
    expect(refused.reason).toContain("circular");
    expect(refused.reason).toContain("sanitized placeholder");
    expect(() => JSON.stringify(refused)).not.toThrow();
    expect(refused.replayPayload.payloadVersion).toBe(1);
    expect(refused.replayPayload.scenarios).toEqual([]);
  });
});

// Review pass 4, SHOULD-1/2 + NICE-1: replay validation is
// clone-first and exact — every doctored or non-JSON payload
// below priced garbage, priced under a laundered shape, or
// threw before the fix. Each refuses ok:false, nothing
// priced, the reason naming the defect, and the refusal
// itself serializes. A genuine payload still reprices
// exactly and returns an identical payload.
describe("review pass 4 replay hardening", () => {
  const genuine = () =>
    runRothCompare(
      sampleCompareBase(),
      [{ name: "Do Nothing", overrides: { ceilings: null } }],
      2026,
      "Do Nothing",
      null,
      { apiContractVersion: 166, engineVersion: "engine-3" },
    );
  const stamps = { apiContractVersion: 166, engineVersion: "engine-3" };

  test("every doctored-shape probe case is refused without pricing", () => {
    const result = genuine();
    expect(result.ok).toBe(true);
    const wire = JSON.stringify(result.replayPayload);
    const defects: {
      label: string;
      doctor: (p: Record<string, any>) => void;
      reasonPart: string;
    }[] = [
      { label: "base empty", doctor: (p) => { p.base = {}; }, reasonPart: "payload.base.birthYearPrimary is missing" },
      { label: "base unknown birthYear key", doctor: (p) => { p.base.birthYear = "x"; }, reasonPart: "payload.base.birthYear is not a saved-shape field" },
      { label: "base all fields garbage strings", doctor: (p) => { for (const k of Object.keys(p.base)) p.base[k] = "x"; }, reasonPart: "payload.base.pretaxCents" },
      { label: "base numeric field garbage string", doctor: (p) => { p.base.annualSpendingCents = "lots"; }, reasonPart: "payload.base.annualSpendingCents is neither a finite number nor null" },
      { label: "base boolean field garbage", doctor: (p) => { p.base.spouseSoleBeneficiary = "yes"; }, reasonPart: "payload.base.spouseSoleBeneficiary is neither a boolean nor null" },
      { label: "base hsaOwner alien", doctor: (p) => { p.base.hsaOwner = "alien"; }, reasonPart: "payload.base.hsaOwner is not one of" },
      { label: "base filingStatus alien", doctor: (p) => { p.base.filingStatus = "married"; }, reasonPart: "payload.base.filingStatus is not one of" },
      { label: "base acaHouseholdSchedule string", doctor: (p) => { p.base.acaHouseholdSchedule = "x"; }, reasonPart: "payload.base.acaHouseholdSchedule is neither an array nor null" },
      { label: "base acaHouseholdSchedule garbage entries", doctor: (p) => { p.base.acaHouseholdSchedule = [{ x: 1 }, "y", null]; }, reasonPart: "payload.base.acaHouseholdSchedule[0]" },
      { label: "base taxableTiers garbage entry", doctor: (p) => { p.base.taxableTiers = [{ sharePct: "x", basisPct: 50 }]; }, reasonPart: "payload.base.taxableTiers[0].sharePct" },
      { label: "base ceilings garbage", doctor: (p) => { p.base.ceilings = { bracketTopPct: 12 }; }, reasonPart: "payload.base.ceilings.irmaaTierCap is missing" },
      { label: "base null resolved balance", doctor: (p) => { p.base.pretaxCents = null; }, reasonPart: "payload.base.pretaxCents is not an explicit finite number" },
      { label: "overrides ceilings string", doctor: (p) => { p.scenarios[0].overrides = { ceilings: "x" }; }, reasonPart: "overrides.ceilings is neither an object nor null" },
      { label: "overrides unknown garbage", doctor: (p) => { p.scenarios[0].overrides = { zzz: { a: [1, 2] }, ceilings: null }; }, reasonPart: "overrides.zzz is not a saved-shape field" },
      { label: "overrides drawOrder garbage", doctor: (p) => { p.scenarios[0].overrides = { drawOrder: "zzz", ceilings: null }; }, reasonPart: "overrides.drawOrder is not one of" },
      { label: "overrides pretax string", doctor: (p) => { p.scenarios[0].overrides = { pretaxCents: "lots", ceilings: null }; }, reasonPart: "overrides.pretaxCents is neither a finite number nor null" },
      { label: "taxReturnActuals empty", doctor: (p) => { p.taxReturnActuals = {}; }, reasonPart: "payload.taxReturnActuals.taxReturnInterestCents is missing" },
      { label: "taxReturnActuals fields garbage", doctor: (p) => { p.taxReturnActuals = { taxReturnInterestCents: "x", taxReturnQualifiedDividendsCents: [], taxReturnOrdinaryDividendsCents: {}, taxReturnYear: "y" }; }, reasonPart: "payload.taxReturnActuals.taxReturnInterestCents" },
      { label: "effectiveInputs missing", doctor: (p) => { delete p.effectiveInputs; }, reasonPart: "payload.effectiveInputs is missing" },
      { label: "effectiveInputs garbage", doctor: (p) => { p.effectiveInputs = "zzz"; }, reasonPart: "effectiveInputs is missing or is not an array" },
      { label: "effectiveInputs null entry", doctor: (p) => { p.effectiveInputs = [null]; }, reasonPart: "payload.effectiveInputs[0] is not an object" },
      { label: "effectiveInputs bogus saved", doctor: (p) => { p.effectiveInputs = [{ name: "Do Nothing", saved: { bogus: 1 } }]; }, reasonPart: "payload.effectiveInputs[0].saved.bogus" },
      { label: "effectiveInputs wrong count", doctor: (p) => { p.effectiveInputs = []; }, reasonPart: "effectiveInputs carries 0 entries for 1 scenarios" },
      { label: "effectiveInputs doctored saved value", doctor: (p) => { p.effectiveInputs[0].saved.pretaxCents += 100; }, reasonPart: "is not the merged saved shape" },
      { label: "provenance api fractional", doctor: (p) => { p.provenance.apiContractVersion = 166.5; }, reasonPart: "provenance is malformed" },
      { label: "extra top key", doctor: (p) => { p.extra = 1; }, reasonPart: "payload.extra is not a key" },
      { label: "extra provenance key", doctor: (p) => { p.provenance.extra = 1; }, reasonPart: "payload.provenance.extra is not a key" },
      { label: "extra nested key in scenario", doctor: (p) => { p.scenarios[0].extra = { deep: [1] }; }, reasonPart: "payload.scenarios[0].extra is not a key" },
    ];
    for (const { label, doctor, reasonPart } of defects) {
      const doctored = JSON.parse(wire);
      doctor(doctored);
      const refused = replayRothCompare(doctored, stamps);
      expect(refused.ok, label).toBe(false);
      expect(refused.scenarios, label).toEqual([]);
      expect(refused.winnerByNetCost, label).toBeNull();
      expect(refused.reason, label).toContain(reasonPart);
      expect(refused.reason, label).toContain("Nothing was priced");
      // A JSON payload is carried unchanged on refusal.
      expect(JSON.stringify(refused.replayPayload), label).toBe(
        JSON.stringify(doctored),
      );
      expect(() => JSON.stringify(refused), label).not.toThrow();
    }
  });

  test("every non-JSON probe case is refused without pricing or throwing", () => {
    const result = genuine();
    const wire = JSON.stringify(result.replayPayload);
    const cases: { label: string; make: () => unknown; reasonPart: string }[] = [
      { label: "base balance NaN", make: () => { const p = JSON.parse(wire); p.base.pretaxCents = Number.NaN; return p; }, reasonPart: "payload.base.pretaxCents is NaN" },
      { label: "base balance Infinity", make: () => { const p = JSON.parse(wire); p.base.pretaxCents = Number.POSITIVE_INFINITY; return p; }, reasonPart: "not a finite JSON number" },
      { label: "circular in base", make: () => { const p = JSON.parse(wire); p.base.self = p.base; return p; }, reasonPart: "circular" },
      { label: "circular in overrides", make: () => { const p = JSON.parse(wire); p.scenarios[0].overrides.self = p.scenarios[0].overrides; return p; }, reasonPart: "circular" },
      { label: "BigInt in base", make: () => { const p = JSON.parse(wire); p.base.pretaxCents = 10n; return p; }, reasonPart: "bigint" },
      { label: "function in overrides", make: () => { const p = JSON.parse(wire); p.scenarios[0].overrides.fn = () => 1; return p; }, reasonPart: "function, not JSON data" },
      { label: "undefined base field", make: () => { const p = JSON.parse(wire); p.base.birthYear = undefined; return p; }, reasonPart: "undefined, not JSON data" },
      { label: "getter throws on base", make: () => { const p = JSON.parse(wire); Object.defineProperty(p, "base", { enumerable: true, get() { throw new Error("boom-getter"); } }); return p; }, reasonPart: "accessor" },
      { label: "getter startYear changes", make: () => { const p = JSON.parse(wire); let n = 0; Object.defineProperty(p, "startYear", { enumerable: true, get() { return n++ === 0 ? 2026 : "garbage"; } }); return p; }, reasonPart: "accessor" },
      { label: "__proto__ in overrides", make: () => { const p = JSON.parse(wire); p.scenarios[0].overrides = JSON.parse('{"__proto__":{"polluted":1},"ceilings":null}'); return p; }, reasonPart: "__proto__" },
      { label: "array as payload with props", make: () => { const p: any[] = []; Object.assign(p, JSON.parse(wire)); return p; }, reasonPart: "not an object" },
      { label: "class instance payload", make: () => { class C {} return Object.assign(new C(), JSON.parse(wire)); }, reasonPart: "not a plain object" },
      { label: "null-proto payload", make: () => Object.assign(Object.create(null), JSON.parse(wire)), reasonPart: "not a plain object" },
    ];
    for (const { label, make, reasonPart } of cases) {
      const refused = replayRothCompare(
        make() as Parameters<typeof replayRothCompare>[0],
        stamps,
      );
      expect(refused.ok, label).toBe(false);
      expect(refused.scenarios, label).toEqual([]);
      expect(refused.reason, label).toContain(reasonPart);
      expect(refused.reason, label).toContain("Nothing was priced");
      // Not plain JSON data: the sanitized placeholder rides
      // instead of a raw clone (review pass 5, SHOULD-2).
      expect(refused.reason, label).toContain("sanitized placeholder");
      expect(refused.replayPayload.scenarios, label).toEqual([]);
      expect(() => JSON.stringify(refused), label).not.toThrow();
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // Unserializable refusals carry the placeholder and say so.
    const circular = JSON.parse(wire);
    circular.base.self = circular.base;
    const refusedCircular = replayRothCompare(circular, stamps);
    expect(refusedCircular.reason).toContain("sanitized placeholder");
    expect(refusedCircular.replayPayload.scenarios).toEqual([]);
    // Expected stamps that are not the payload's refuse too.
    const refusedStamps = replayRothCompare(JSON.parse(wire), {
      apiContractVersion: Number.NaN,
      engineVersion: "engine-3",
    });
    expect(refusedStamps.ok).toBe(false);
    expect(refusedStamps.reason).toContain("contract/engine stamps");
  });

  test("genuine payload reprices exactly, identical and idempotent", () => {
    const result = genuine();
    const wire = JSON.stringify(result.replayPayload);
    const replayed = replayRothCompare(JSON.parse(wire), stamps);
    expect(replayed.ok).toBe(true);
    expect(replayed.scenarios[0]!.netCostCents).toBe(
      result.scenarios[0]!.netCostCents,
    );
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
    const replayedAgain = replayRothCompare(
      JSON.parse(JSON.stringify(replayed.replayPayload)),
      stamps,
    );
    expect(replayedAgain.ok).toBe(true);
    expect(JSON.stringify(replayedAgain.replayPayload)).toBe(wire);
  });

  test("caller extras are not carried into the payload; saved-record keys are", () => {
    // The action layer's resolved base is its whole request
    // spread: scenarios / baselineName ride along beside the
    // saved shape, and cashSetAsideCents is a saved-record
    // field. The payload carries the saved shape alone
    // (cashSetAsideCents included), so it replays identical.
    const base = {
      ...sampleCompareBase(),
      cashSetAsideCents: 500_00,
      scenarios: [{ name: "Do Nothing", overrides: { ceilings: null } }],
      baselineName: "Do Nothing",
    } as ReturnType<typeof sampleCompareBase>;
    const result = runRothCompare(
      base,
      [{ name: "Do Nothing", overrides: { ceilings: null } }],
      2026,
      "Do Nothing",
      null,
      stamps,
    );
    expect(result.ok).toBe(true);
    const payloadBase = result.replayPayload.base as Record<string, unknown>;
    expect(payloadBase.scenarios).toBeUndefined();
    expect(payloadBase.baselineName).toBeUndefined();
    expect(payloadBase.cashSetAsideCents).toBe(500_00);
    const wire = JSON.stringify(result.replayPayload);
    const replayed = replayRothCompare(JSON.parse(wire), stamps);
    expect(replayed.ok).toBe(true);
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
  });

  test("an explicit null balance clear in overrides replays identical", () => {
    const result = runRothCompare(
      sampleCompareBase(),
      [
        {
          name: "No pre-tax",
          overrides: { ceilings: null, pretaxCents: null },
        },
      ],
      2026,
      "No pre-tax",
      null,
      stamps,
    );
    expect(result.ok).toBe(true);
    // The clear keeps its null in the scenarios list; the
    // effective shape shows the explicit $0 it priced as
    // (review pass 5, SHOULD-1).
    expect(
      result.replayPayload.scenarios[0]!.overrides.pretaxCents,
    ).toBeNull();
    expect(result.replayPayload.effectiveInputs[0]!.saved.pretaxCents).toBe(0);
    const wire = JSON.stringify(result.replayPayload);
    const replayed = replayRothCompare(JSON.parse(wire), stamps);
    expect(replayed.ok).toBe(true);
    expect(replayed.scenarios[0]!.netCostCents).toBe(
      result.scenarios[0]!.netCostCents,
    );
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
  });
});

// Review pass 5, SHOULD-1/2: construction and validation
// agree, so every genuine payload replays — null resolved
// balances (no snapshot), duplicate and empty scenario
// names, refused runs, and the direct-engine shapes
// (out-of-range startYear, partial tax-return actuals, a
// null ceilings era modifier) — and replay is clone-first
// from the descriptor scan: accessors, toJSON, and proxy
// get traps are never invoked, the carried clone comes
// only from the scanned clone, non-JSON and non-object
// payloads carry the sanitized placeholder, and the
// expected stamps are snapshotted exactly once.
describe("review pass 5 construction-vs-validation and clone-first", () => {
  const stamps = { apiContractVersion: 166, engineVersion: "engine-3" };
  const cloneJson = (v: unknown) => JSON.parse(JSON.stringify(v));

  // A genuine run replays exactly: same ok, same reason,
  // same figures, identical payload, and a replay of the
  // replay is stable.
  const expectExactReplay = (
    result: ReturnType<typeof runRothCompare>,
  ) => {
    const wire = JSON.stringify(result.replayPayload);
    const replayed = replayRothCompare(JSON.parse(wire), stamps);
    expect(replayed.ok).toBe(result.ok);
    expect(replayed.reason).toBe(result.reason);
    expect(replayed.baselineName).toBe(result.baselineName);
    expect(replayed.scenarios.length).toBe(result.scenarios.length);
    for (let i = 0; i < result.scenarios.length; i++) {
      expect(replayed.scenarios[i]!.name).toBe(result.scenarios[i]!.name);
      expect(replayed.scenarios[i]!.netCostCents).toBe(
        result.scenarios[i]!.netCostCents,
      );
      expect(replayed.scenarios[i]!.deltaNetCostCents).toBe(
        result.scenarios[i]!.deltaNetCostCents,
      );
      expect(replayed.scenarios[i]!.years).toEqual(result.scenarios[i]!.years);
    }
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
    const replayedAgain = replayRothCompare(
      JSON.parse(JSON.stringify(replayed.replayPayload)),
      stamps,
    );
    expect(replayedAgain.ok).toBe(result.ok);
    expect(JSON.stringify(replayedAgain.replayPayload)).toBe(wire);
    return replayed;
  };

  test("null resolved balances with no snapshot record the explicit $0 and replay exact", () => {
    // The fresh-user action shape: balances null, no
    // snapshot to follow, so resolution leaves them null
    // and the plan builder prices each $0.
    const base = resolvePlanBalances(
      {
        ...sampleCompareBase(),
        pretaxCents: null,
        pretaxSpouseCents: null,
        rothCents: null,
        taxableCents: null,
        hsaCents: null,
      },
      null,
    );
    expect(base.pretaxCents).toBeNull();
    const result = runRothCompare(
      base,
      [{ name: "A", overrides: { ceilings: null } }],
      2026,
      "A",
      null,
      stamps,
    );
    expect(result.ok).toBe(true);
    const payload = result.replayPayload;
    expect(payload.base.pretaxCents).toBe(0);
    expect(payload.base.rothCents).toBe(0);
    expect(payload.base.taxableCents).toBe(0);
    expect(payload.base.hsaCents).toBe(0);
    expect(payload.effectiveInputs[0]!.saved.pretaxCents).toBe(0);
    expect(payload.effectiveInputs[0]!.saved.rothCents).toBe(0);
    expect(payload.effectiveInputs[0]!.saved.taxableCents).toBe(0);
    expect(payload.effectiveInputs[0]!.saved.hsaCents).toBe(0);
    expectExactReplay(result);
  });

  test("duplicate and empty scenario names price and replay exact, matched by position", () => {
    // Duplicates are admitted at the action boundary today,
    // so replay accepts them (the least-breaking choice):
    // effective inputs match by position and the baseline
    // is the first scenario of its name.
    const dup = runRothCompare(
      sampleCompareBase(),
      [
        { name: "A", overrides: {} },
        { name: "A", overrides: { ceilings: null } },
      ],
      2026,
      "A",
      null,
      stamps,
    );
    expect(dup.ok).toBe(true);
    expect(dup.baselineName).toBe("A");
    expect(dup.scenarios[0]!.deltaNetCostCents).toBe(0);
    expect(dup.scenarios[1]!.deltaNetCostCents).toBe(
      dup.scenarios[1]!.netCostCents - dup.scenarios[0]!.netCostCents,
    );
    expectExactReplay(dup);

    const empty = runRothCompare(
      sampleCompareBase(),
      [{ name: "", overrides: {} }],
      2026,
      "",
      null,
      stamps,
    );
    expect(empty.ok).toBe(true);
    expect(empty.baselineName).toBe("");
    expectExactReplay(empty);
  });

  test("refused runs replay to the same refusal with the identical payload", () => {
    const cases: {
      label: string;
      result: ReturnType<typeof runRothCompare>;
    }[] = [
      {
        label: "birth year null",
        result: runRothCompare(
          { ...sampleCompareBase(), birthYearPrimary: null },
          [{ name: "A", overrides: {} }],
          2026,
          "A",
          null,
          stamps,
        ),
      },
      {
        label: "birth year cleared by the second scenario",
        result: runRothCompare(
          sampleCompareBase(),
          [
            { name: "A", overrides: {} },
            { name: "B", overrides: { birthYearPrimary: null } },
          ],
          2026,
          "A",
          null,
          stamps,
        ),
      },
      {
        label: "baseline names no scenario",
        result: runRothCompare(
          sampleCompareBase(),
          [{ name: "A", overrides: {} }],
          2026,
          "ZZZ",
          null,
          stamps,
        ),
      },
      {
        label: "empty scenarios",
        result: runRothCompare(sampleCompareBase(), [], 2026, null, null, stamps),
      },
      {
        label: "empty scenarios with a baseline name",
        result: runRothCompare(
          sampleCompareBase(),
          [],
          2026,
          "ZZZ",
          null,
          stamps,
        ),
      },
    ];
    for (const { label, result } of cases) {
      expect(result.ok, label).toBe(false);
      // One effective shape per scenario, refused run too.
      expect(result.replayPayload.effectiveInputs.length, label).toBe(
        result.replayPayload.scenarios.length,
      );
      const replayed = expectExactReplay(result);
      expect(replayed.scenarios, label).toEqual([]);
      expect(replayed.winnerByNetCost, label).toBeNull();
    }
  });

  test("direct-engine shapes replay exact: startYear, partial actuals, ceilings defaults", () => {
    // A finite startYear outside the old 1900-2200 window
    // (and a fractional one) is what the direct engine
    // priced from; the payload records it and replay
    // accepts it.
    for (const startYear of [1899, 2026.5, 2201]) {
      const result = runRothCompare(
        sampleCompareBase(),
        [{ name: "A", overrides: { ceilings: null } }],
        startYear,
        "A",
        null,
        stamps,
      );
      expect(result.ok).toBe(true);
      expect(result.replayPayload.startYear).toBe(startYear);
      expectExactReplay(result);
    }

    // Partial actuals record the four stored fields, the
    // absent lines null; caller extras are not carried.
    const partial = runRothCompare(
      sampleCompareBase(),
      [{ name: "A", overrides: {} }],
      2026,
      "A",
      {
        taxReturnInterestCents: 100_00,
        taxReturnYear: 2025,
        extra: 9,
      } as never,
      stamps,
    );
    expect(partial.ok).toBe(true);
    expect(partial.replayPayload.taxReturnActuals).toEqual({
      taxReturnInterestCents: 100_00,
      taxReturnQualifiedDividendsCents: null,
      taxReturnOrdinaryDividendsCents: null,
      taxReturnYear: 2025,
    });
    expectExactReplay(partial);

    // A JS caller's null era modifier, null ceilings
    // booleans, and a partial ceilings object record the
    // priced defaults and replay exact — the same figures
    // as the explicitly filled shape.
    const ceilingsCases: Record<string, unknown>[] = [
      {
        bracketTopPct: 12,
        irmaaTierCap: null,
        ltcgZeroCap: false,
        acaCliffCap: false,
        acaCliffCapFamilyOnly: null,
        magiCapCents: null,
      },
      { bracketTopPct: 12 },
      {
        bracketTopPct: 12,
        irmaaTierCap: null,
        ltcgZeroCap: null,
        acaCliffCap: null,
        magiCapCents: null,
        extra: 1,
      },
    ];
    const filled = runRothCompare(
      sampleCompareBase(),
      [
        {
          name: "A",
          overrides: {
            ceilings: {
              bracketTopPct: 12,
              irmaaTierCap: null,
              ltcgZeroCap: false,
              acaCliffCap: false,
              magiCapCents: null,
            },
          },
        },
      ],
      2026,
      "A",
      null,
      stamps,
    );
    for (const ceilings of ceilingsCases) {
      const result = runRothCompare(
        sampleCompareBase(),
        [{ name: "A", overrides: { ceilings } as never }],
        2026,
        "A",
        null,
        stamps,
      );
      expect(result.ok).toBe(true);
      expect(result.scenarios[0]!.netCostCents).toBe(
        filled.scenarios[0]!.netCostCents,
      );
      const recorded = result.replayPayload.scenarios[0]!.overrides
        .ceilings as Record<string, unknown>;
      expect(recorded.ltcgZeroCap).toBe(false);
      expect(recorded.acaCliffCap).toBe(false);
      expect(recorded.extra).toBeUndefined();
      if ("acaCliffCapFamilyOnly" in recorded) {
        expect(recorded.acaCliffCapFamilyOnly).toBe(false);
      }
      expectExactReplay(result);
    }

    // Nested array-entry extras are not carried either.
    const tiers = runRothCompare(
      {
        ...sampleCompareBase(),
        taxableTiers: [{ sharePct: 60, basisPct: 80, extra: 1 } as never],
      },
      [{ name: "A", overrides: { ceilings: null } }],
      2026,
      "A",
      null,
      stamps,
    );
    expect(tiers.ok).toBe(true);
    expect(tiers.replayPayload.base.taxableTiers).toEqual([
      { sharePct: 60, basisPct: 80 },
    ]);
    expectExactReplay(tiers);
  });

  test("clone-first: accessors and toJSON are never invoked, placeholder carried", () => {
    const genuine = runRothCompare(
      sampleCompareBase(),
      [{ name: "A", overrides: { ceilings: null } }],
      2026,
      "A",
      null,
      stamps,
    );
    const wire = JSON.stringify(genuine.replayPayload);

    let getterCalls = 0;
    const withGetter = JSON.parse(wire);
    Object.defineProperty(withGetter, "startYear", {
      enumerable: true,
      get() {
        getterCalls++;
        return 2026;
      },
    });
    const refusedGetter = replayRothCompare(withGetter, stamps);
    expect(refusedGetter.ok).toBe(false);
    expect(getterCalls).toBe(0);
    expect(refusedGetter.reason).toContain("accessor");
    expect(refusedGetter.reason).toContain("sanitized placeholder");
    expect(refusedGetter.replayPayload.scenarios).toEqual([]);

    let toJsonCalls = 0;
    const fabricating = {
      toJSON: () => {
        toJsonCalls++;
        return JSON.parse(wire);
      },
    };
    const refusedToJson = replayRothCompare(
      fabricating as never,
      stamps,
    );
    expect(refusedToJson.ok).toBe(false);
    expect(toJsonCalls).toBe(0);
    expect(refusedToJson.replayPayload.scenarios).toEqual([]);

    let baseGetterCalls = 0;
    const withBaseGetter = JSON.parse(wire);
    Object.defineProperty(withBaseGetter, "base", {
      enumerable: true,
      get() {
        baseGetterCalls++;
        return JSON.parse(wire).base;
      },
    });
    const refusedBaseGetter = replayRothCompare(withBaseGetter, stamps);
    expect(refusedBaseGetter.ok).toBe(false);
    expect(baseGetterCalls).toBe(0);
    expect(refusedBaseGetter.replayPayload.scenarios).toEqual([]);

    // A function value is refused with the placeholder —
    // never a raw clone that silently dropped it.
    const withFn = JSON.parse(wire);
    withFn.base.fn = () => 1;
    withFn.extraUndef = undefined;
    const refusedFn = replayRothCompare(withFn, stamps);
    expect(refusedFn.ok).toBe(false);
    expect(refusedFn.reason).toContain("sanitized placeholder");
    expect(refusedFn.replayPayload.scenarios).toEqual([]);
    expect("fn" in (refusedFn.replayPayload.base as object)).toBe(false);

    // Non-plain and non-object payloads carry the
    // placeholder, not a raw clone of themselves.
    for (const garbage of [
      new Map(Object.entries(JSON.parse(wire))),
      "payload",
      1,
      [],
      null,
    ]) {
      const refused = replayRothCompare(garbage as never, stamps);
      expect(refused.ok).toBe(false);
      expect(refused.reason).toContain("sanitized placeholder");
      expect(refused.replayPayload.payloadVersion).toBe(1);
      expect(refused.replayPayload.scenarios).toEqual([]);
      expect(() => JSON.stringify(refused)).not.toThrow();
    }

    // Array extras (non-enumerable or symbol) and a Date
    // field are not plain JSON data.
    const arrayExtra = JSON.parse(wire);
    Object.defineProperty(arrayExtra.scenarios, "extra", {
      enumerable: false,
      value: 1,
    });
    const refusedArrayExtra = replayRothCompare(arrayExtra, stamps);
    expect(refusedArrayExtra.ok).toBe(false);
    expect(refusedArrayExtra.reason).toContain("non-enumerable");
    expect(refusedArrayExtra.replayPayload.scenarios).toEqual([]);

    const arraySymbol = JSON.parse(wire);
    arraySymbol.scenarios[Symbol("x")] = 1;
    const refusedSymbol = replayRothCompare(arraySymbol, stamps);
    expect(refusedSymbol.ok).toBe(false);
    expect(refusedSymbol.reason).toContain("symbol keys");
    expect(refusedSymbol.replayPayload.scenarios).toEqual([]);

    const withDate = JSON.parse(wire);
    withDate.base.birthYearPrimary = new Date(0);
    const refusedDate = replayRothCompare(withDate, stamps);
    expect(refusedDate.ok).toBe(false);
    expect(refusedDate.reason).toContain("not a plain object");
    expect(refusedDate.replayPayload.scenarios).toEqual([]);

    // Deep nesting refuses by depth, placeholder carried.
    const deep = JSON.parse(wire);
    let cur: Record<string, unknown> = {};
    deep.extra = cur;
    for (let i = 0; i < 1000; i++) {
      cur.next = {};
      cur = cur.next as Record<string, unknown>;
    }
    const refusedDeep = replayRothCompare(deep, stamps);
    expect(refusedDeep.ok).toBe(false);
    expect(refusedDeep.reason).toContain("nested too deeply");
    expect(refusedDeep.replayPayload.scenarios).toEqual([]);
  });

  test("clone-first: proxy get traps are never invoked; descriptors present the data", () => {
    const genuine = runRothCompare(
      sampleCompareBase(),
      [{ name: "A", overrides: { ceilings: null } }],
      2026,
      "A",
      null,
      stamps,
    );
    const wire = JSON.stringify(genuine.replayPayload);
    let getCalls = 0;
    const proxy = new Proxy(JSON.parse(wire), {
      get() {
        getCalls++;
        throw new Error("boom-proxy");
      },
    });
    const replayed = replayRothCompare(proxy, stamps);
    expect(replayed.ok).toBe(true);
    expect(getCalls).toBe(0);
    expect(replayed.scenarios[0]!.netCostCents).toBe(
      genuine.scenarios[0]!.netCostCents,
    );
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
  });

  test("expected stamps are snapshotted once and cannot launder", () => {
    const genuine = runRothCompare(
      sampleCompareBase(),
      [{ name: "A", overrides: { ceilings: null } }],
      2026,
      "A",
      null,
      stamps,
    );
    const wire = JSON.stringify(genuine.replayPayload);
    let calls = 0;
    const expected: Record<string, unknown> = { engineVersion: "engine-3" };
    Object.defineProperty(expected, "apiContractVersion", {
      enumerable: true,
      get() {
        calls++;
        return calls === 1 ? 166 : 999;
      },
    });
    const replayed = replayRothCompare(
      JSON.parse(wire),
      expected as never,
    );
    expect(replayed.ok).toBe(true);
    expect(calls).toBe(1);
    expect(replayed.replayPayload.provenance.apiContractVersion).toBe(166);
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
  });

  test("doctored effective shape still refuses; shuffled keys replay to the genuine payload", () => {
    const genuine = runRothCompare(
      sampleCompareBase(),
      [{ name: "A", overrides: { ceilings: null } }],
      2026,
      "A",
      null,
      stamps,
    );
    const wire = JSON.stringify(genuine.replayPayload);

    const doctored = JSON.parse(wire);
    doctored.effectiveInputs[0].saved.ceilings = {
      bracketTopPct: 22,
      irmaaTierCap: null,
      ltcgZeroCap: false,
      acaCliffCap: false,
      magiCapCents: null,
    };
    const refused = replayRothCompare(doctored, stamps);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain("is not the merged saved shape");
    // Plain JSON shape defect: the scanned clone is carried.
    expect(JSON.stringify(refused.replayPayload)).toBe(
      JSON.stringify(doctored),
    );

    const parsed = JSON.parse(wire);
    const shuffled: Record<string, unknown> = {};
    for (const k of Object.keys(parsed).reverse()) shuffled[k] = parsed[k];
    const replayed = replayRothCompare(shuffled as never, stamps);
    expect(replayed.ok).toBe(true);
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
    expect(cloneJson(replayed.replayPayload)).toEqual(parsed);
  });
});

describe("review pass 6 missing-key canonicalization, snapshot-at-entry, NaN guards", () => {
  const stamps = { apiContractVersion: 166, engineVersion: "engine-3" };
  const cloneJson = (v: unknown) => JSON.parse(JSON.stringify(v));

  const expectExactReplay = (
    result: ReturnType<typeof runRothCompare>,
  ) => {
    const wire = JSON.stringify(result.replayPayload);
    const replayed = replayRothCompare(JSON.parse(wire), stamps);
    expect(replayed.ok).toBe(result.ok);
    expect(replayed.reason).toBe(result.reason);
    expect(replayed.baselineName).toBe(result.baselineName);
    expect(replayed.scenarios.length).toBe(result.scenarios.length);
    for (let i = 0; i < result.scenarios.length; i++) {
      expect(replayed.scenarios[i]!.netCostCents).toBe(
        result.scenarios[i]!.netCostCents,
      );
      expect(replayed.scenarios[i]!.years).toEqual(result.scenarios[i]!.years);
    }
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
    return replayed;
  };

  test("every missing required base key records its priced null (balances $0) and replays exact", () => {
    const required = [
      "birthYearSpouse", "filingStatus", "taxableBasisPct",
      "annualSpendingCents", "retirementAge", "endAge",
      "expectedReturnPct", "ssPrimaryAnnualCents",
      "ssPrimaryStartAge", "ssSpouseAnnualCents",
      "ssSpouseStartAge", "otherOrdinaryCents",
      "taxExemptInterestCents", "convertedAlreadyCents",
      "windowStartAge", "windowStopAge", "payTaxFrom",
      "protectMinTaxableCents", "drawOrder",
      "spouseSoleBeneficiary", "acaHouseholdSize",
      "acaHouseholdSchedule", "acaBenchmarkCoupleCents",
      "acaBenchmarkSingleCents", "inflationPct", "stateRatePct",
      "heirRatePct",
    ];
    for (const k of required) {
      const b: Record<string, unknown> = { ...sampleCompareBase() };
      delete b[k];
      const result = runRothCompare(
        b as never,
        [{ name: "A", overrides: {} }],
        2026,
        "A",
        null,
        stamps,
      );
      expect(result.ok).toBe(true);
      const payload = result.replayPayload as unknown as {
        base: Record<string, unknown>;
        effectiveInputs: { saved: Record<string, unknown> }[];
      };
      expect(payload.base[k]).toBeNull();
      expect(payload.effectiveInputs[0]!.saved[k]).toBeNull();
      expectExactReplay(result);
    }
    for (const k of ["pretaxCents", "rothCents", "taxableCents", "hsaCents"]) {
      const b: Record<string, unknown> = { ...sampleCompareBase() };
      delete b[k];
      const result = runRothCompare(
        b as never,
        [{ name: "A", overrides: {} }],
        2026,
        "A",
        null,
        stamps,
      );
      expect(result.ok).toBe(true);
      const payload = result.replayPayload as unknown as {
        base: Record<string, unknown>;
        effectiveInputs: { saved: Record<string, unknown> }[];
      };
      expect(payload.base[k]).toBe(0);
      expect(payload.effectiveInputs[0]!.saved[k]).toBe(0);
      expectExactReplay(result);
    }
    // Undefined is the JSON spelling of absent: same fill.
    const undef = runRothCompare(
      { ...sampleCompareBase(), heirRatePct: undefined } as never,
      [{ name: "A", overrides: {} }],
      2026,
      "A",
      null,
      stamps,
    );
    expect(undef.ok).toBe(true);
    expect(undef.replayPayload.base.heirRatePct).toBeNull();
    expectExactReplay(undef);
  });

  test("missing birthYearPrimary replays the same refusal; an override supplying a missing key prices exact", () => {
    const b: Record<string, unknown> = { ...sampleCompareBase() };
    delete b.birthYearPrimary;
    const refused = runRothCompare(
      b as never,
      [{ name: "A", overrides: {} }],
      2026,
      "A",
      null,
      stamps,
    );
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain("needs a birth year");
    expect(refused.replayPayload.base.birthYearPrimary).toBeNull();
    expectExactReplay(refused);

    const b2: Record<string, unknown> = { ...sampleCompareBase() };
    delete b2.heirRatePct;
    const supplied = runRothCompare(
      b2 as never,
      [{ name: "A", overrides: { heirRatePct: 24 } }],
      2026,
      "A",
      null,
      stamps,
    );
    expect(supplied.ok).toBe(true);
    expect(supplied.replayPayload.base.heirRatePct).toBeNull();
    expect(supplied.replayPayload.effectiveInputs[0]!.saved.heirRatePct).toBe(24);
    expectExactReplay(supplied);
  });

  test("partial array entries record their priced defaults and replay exact", () => {
    const run = (over: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
      runRothCompare(
        { ...sampleCompareBase(), ...over } as never,
        [{ name: "A", overrides } as never],
        2026,
        "A",
        null,
        stamps,
      );

    // Tiers: absent share prices 0% (the snapshot fill is
    // what prices, so a multi-tier shape prices the filled
    // shares, not a NaN-poisoned share total); null basis
    // prices 0%.
    const tiers = run({
      taxableTiers: [{ basisPct: 60 }, { sharePct: 100, basisPct: 60 }],
    });
    expect(tiers.ok).toBe(true);
    expect(tiers.replayPayload.base.taxableTiers).toEqual([
      { sharePct: 0, basisPct: 60 },
      { sharePct: 100, basisPct: 60 },
    ]);
    const tiersExplicit = run({
      taxableTiers: [
        { sharePct: 0, basisPct: 60 },
        { sharePct: 100, basisPct: 60 },
      ],
    });
    expect(tiers.scenarios[0]!.netCostCents).toBe(
      tiersExplicit.scenarios[0]!.netCostCents,
    );
    expectExactReplay(tiers);
    const tiersNullBasis = run({
      taxableTiers: [{ sharePct: 100, basisPct: null }],
    });
    expect(tiersNullBasis.replayPayload.base.taxableTiers).toEqual([
      { sharePct: 100, basisPct: 0 },
    ]);
    expectExactReplay(tiersNullBasis);
    // The same fill in an overrides patch.
    const tiersOverride = run({}, { taxableTiers: [{ basisPct: 60 }] });
    expect(tiersOverride.replayPayload.scenarios[0]!.overrides.taxableTiers).toEqual([
      { sharePct: 0, basisPct: 60 },
    ]);
    expectExactReplay(tiersOverride);

    // Schedule: an unusable step is dropped, never guessed.
    for (const schedule of [[{ fromYear: 2030 }], [{ householdSize: 2 }]]) {
      const r = run({ acaHouseholdSchedule: schedule });
      expect(r.ok).toBe(true);
      expect(r.replayPayload.base.acaHouseholdSchedule).toEqual([]);
      expect(r.replayPayload.effectiveInputs[0]!.saved.acaHouseholdSchedule).toBeNull();
      expectExactReplay(r);
    }

    // Education: absent AOTC mark is not-eligible, absent
    // expenses $0, a year-less entry prices in no year.
    const edu = run({
      educationStudents: [
        { year: 2030, expensesCents: 400000 },
        { expensesCents: 400000, aotcEligible: true },
        { year: 2031, aotcEligible: true },
      ],
    });
    expect(edu.replayPayload.base.educationStudents).toEqual([
      { year: 2030, expensesCents: 400000, aotcEligible: false },
      { year: 2031, expensesCents: 0, aotcEligible: true },
    ]);
    expectExactReplay(edu);

    // Lots: absent amounts / year record the $0 / year-0 lot.
    const lots = run({ rothConversionLotsPrimary: [{ year: 2024 }] });
    expect(lots.replayPayload.base.rothConversionLotsPrimary).toEqual([
      { year: 2024, taxableAmountCents: 0, nontaxableAmountCents: 0 },
    ]);
    expectExactReplay(lots);
    const lotsNoYear = run({
      rothConversionLotsSpouse: [{ taxableAmountCents: 100000 }],
    });
    expect(lotsNoYear.replayPayload.base.rothConversionLotsSpouse).toEqual([
      { year: 0, taxableAmountCents: 100000, nontaxableAmountCents: 0 },
    ]);
    expectExactReplay(lotsNoYear);

    // IRMAA seed: an entry without a filing status (or
    // MAGI) is dropped — on a shape where the seed engages
    // (primary 65 in the start year, high MAGI) it prices
    // exactly as no seed, never as an invented MFJ seed.
    const old = { birthYearPrimary: 1961 };
    const seedPartial = run({
      ...old,
      irmaaLookbackSeedCents: [{ year: 2024, magiCents: 90000000 }],
    });
    const seedNone = run({ ...old, irmaaLookbackSeedCents: null });
    const seedMfj = run({
      ...old,
      irmaaLookbackSeedCents: [
        { year: 2024, magiCents: 90000000, filingStatus: "mfj" },
      ],
    });
    expect(seedPartial.replayPayload.base.irmaaLookbackSeedCents).toEqual([]);
    expect(seedPartial.scenarios[0]!.netCostCents).toBe(
      seedNone.scenarios[0]!.netCostCents,
    );
    expect(seedPartial.scenarios[0]!.netCostCents).not.toBe(
      seedMfj.scenarios[0]!.netCostCents,
    );
    expectExactReplay(seedPartial);
  });

  test("a tier with no basis percentage refuses at entry, and its payload refuses by name", () => {
    for (const make of [
      () =>
        runRothCompare(
          { ...sampleCompareBase(), taxableTiers: [{ sharePct: 100 }] } as never,
          [{ name: "A", overrides: {} }],
          2026,
          "A",
          null,
          stamps,
        ),
      () =>
        runRothCompare(
          sampleCompareBase(),
          [{ name: "A", overrides: { taxableTiers: [{ sharePct: 100 }] } } as never],
          2026,
          "A",
          null,
          stamps,
        ),
      () =>
        runRothCompare(
          {
            ...sampleCompareBase(),
            taxableTiers: [{ sharePct: 100, basisPct: undefined }],
          } as never,
          [{ name: "A", overrides: {} }],
          2026,
          "A",
          null,
          stamps,
        ),
    ]) {
      const result = make();
      expect(result.ok).toBe(false);
      // Review pass 7: entry validation refuses it naming
      // the missing key, before any pricing.
      expect(result.reason).toContain("basisPct is missing");
      expect(result.scenarios).toEqual([]);
      const wire = JSON.stringify(result.replayPayload);
      const replayed = replayRothCompare(JSON.parse(wire), stamps);
      expect(replayed.ok).toBe(false);
      expect(replayed.reason).toContain("basisPct is missing");
      expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
    }
  });

  test("snapshot-at-entry: changing getters and proxies are read once and replay exact", () => {
    // Spending getter that changes after N reads, every N:
    // the snapshot read is the only read.
    for (const n of [0, 1, 2, 3]) {
      let calls = 0;
      const b: Record<string, unknown> = { ...sampleCompareBase() };
      const origSpend = b.annualSpendingCents as number;
      Object.defineProperty(b, "annualSpendingCents", {
        enumerable: true,
        get() {
          calls++;
          return calls <= n ? origSpend : origSpend / 2;
        },
      });
      const result = runRothCompare(
        b as never,
        [{ name: "A", overrides: {} }],
        2026,
        "A",
        null,
        stamps,
      );
      expect(result.ok).toBe(true);
      expect(calls).toBe(1);
      expect(result.replayPayload.base.annualSpendingCents).toBe(
        n === 0 ? origSpend / 2 : origSpend,
      );
      expectExactReplay(result);
    }

    // Ceilings getter on the base and on the overrides.
    for (const where of ["base", "overrides"] as const) {
      let calls = 0;
      const holder: Record<string, unknown> =
        where === "base" ? { ...sampleCompareBase() } : {};
      Object.defineProperty(holder, "ceilings", {
        enumerable: true,
        get() {
          calls++;
          return calls === 1 ? cloneJson(FILL_12_CEILINGS) : null;
        },
      });
      const result = runRothCompare(
        (where === "base" ? holder : sampleCompareBase()) as never,
        [
          {
            name: "A",
            overrides: where === "overrides" ? holder : {},
          } as never,
        ],
        2026,
        "A",
        null,
        stamps,
      );
      expect(result.ok).toBe(true);
      expect(calls).toBe(1);
      expectExactReplay(result);
    }

    // Scenario name getter.
    {
      let calls = 0;
      const sc: Record<string, unknown> = { overrides: {} };
      Object.defineProperty(sc, "name", {
        enumerable: true,
        get() {
          calls++;
          return calls === 1 ? "A" : "B";
        },
      });
      const result = runRothCompare(
        sampleCompareBase(),
        [sc as never],
        2026,
        "A",
        null,
        stamps,
      );
      expect(result.ok).toBe(true);
      expect(calls).toBe(1);
      expect(result.baselineName).toBe("A");
      expectExactReplay(result);
    }

    // Base proxy whose spending changes on a later get:
    // each property is gotten once, at the snapshot.
    {
      const gets = new Map<string, number>();
      const target = { ...sampleCompareBase() } as Record<string, unknown>;
      const proxy = new Proxy(target, {
        get(t, k, r) {
          const key = String(k);
          gets.set(key, (gets.get(key) ?? 0) + 1);
          const v = Reflect.get(t, k, r);
          return key === "annualSpendingCents" &&
            (gets.get(key) ?? 0) > 1
            ? (v as number) / 2
            : v;
        },
      });
      const result = runRothCompare(
        proxy as never,
        [{ name: "A", overrides: {} }],
        2026,
        "A",
        null,
        stamps,
      );
      expect(result.ok).toBe(true);
      expect(gets.get("annualSpendingCents")).toBe(1);
      expectExactReplay(result);
    }

    // Actuals getter: read once, payload records that read.
    {
      let calls = 0;
      const actuals: Record<string, unknown> = {
        taxReturnQualifiedDividendsCents: null,
        taxReturnOrdinaryDividendsCents: null,
        taxReturnYear: 2025,
      };
      Object.defineProperty(actuals, "taxReturnInterestCents", {
        enumerable: true,
        get() {
          calls++;
          return calls === 1 ? 10000 : 99999900;
        },
      });
      const result = runRothCompare(
        {
          ...sampleCompareBase(),
          taxableDividendYieldPct: null,
          taxableInterestYieldPct: null,
        },
        [{ name: "A", overrides: {} }],
        2026,
        "A",
        actuals as never,
        stamps,
      );
      expect(result.ok).toBe(true);
      expect(calls).toBe(1);
      expect(result.replayPayload.taxReturnActuals?.taxReturnInterestCents).toBe(10000);
      expectExactReplay(result);
    }
  });

  test("NaN guards: integrity, funding residue, and harvest settlement never crown or carry NaN", () => {
    const fake = (res: unknown) =>
      ({
        years: [
          {
            year: 2035,
            settlementConverged: true,
            settlementMismatchCents: {
              gains: 0,
              pretax: 0,
              roth: 0,
              hsa: 0,
              acaCredit: 0,
            },
            ceilingBreached: false,
            conversion: 0,
            spendShortfall: 0,
            harvestTaxResidualCents: res,
          },
        ],
        lifetimeUnpaidTax: 0,
      }) as never;
    for (const res of [NaN, Infinity, -Infinity]) {
      const v = assessCandidateIntegrity(fake(res));
      expect(v.status).toBe("invalid");
      expect(v.reasons.join(" ")).toContain("not a finite number");
      expect(v.reasons.join(" ")).toContain("2035");
      // Review pass 7, NICE-1: the reported maximum is the
      // finite cap, never Infinity on the wire.
      expect(v.maxHarvestTaxResidualCents).toBe(
        Number.MAX_SAFE_INTEGER,
      );
      expect(
        JSON.parse(JSON.stringify(v)).maxHarvestTaxResidualCents,
      ).toBe(Number.MAX_SAFE_INTEGER);
    }
    // A garbage-typed residual is non-finite too; a finite
    // one past the cap reports the cap with its own reason.
    const stringRes = assessCandidateIntegrity(fake("5"));
    expect(stringRes.status).toBe("invalid");
    expect(stringRes.maxHarvestTaxResidualCents).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    const hugeRes = assessCandidateIntegrity(fake(1e20));
    expect(hugeRes.status).toBe("invalid");
    expect(hugeRes.maxHarvestTaxResidualCents).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(hugeRes.reasons.join(" ")).toContain(
      `harvest ${Number.MAX_SAFE_INTEGER}¢`,
    );
    const smallRes = assessCandidateIntegrity(fake(3));
    expect(smallRes.status).toBe("invalid");
    expect(smallRes.maxHarvestTaxResidualCents).toBe(3);
    expect(assessCandidateIntegrity(fake(2)).status).toBe("valid");
    expect(assessCandidateIntegrity(fake(undefined)).status).toBe("valid");

    expect(fundingResidueDiagnostic(NaN, [{ key: "a", cents: 1 }])).toEqual({
      residueCents: 0,
      reconciledInto: null,
    });
    expect(
      fundingResidueDiagnostic(Infinity, [{ key: "a", cents: 1 }]),
    ).toEqual({ residueCents: 0, reconciledInto: null });
    expect(fundingResidueDiagnostic(5, [{ key: "a", cents: 1 }])).toEqual({
      residueCents: 5,
      reconciledInto: "a",
    });

    expect(harvestResidualSettlement(NaN, 5)).toEqual({
      unpaidTaxAdd: 5,
      refundCredit: 0,
    });
    expect(harvestResidualSettlement(5, NaN)).toEqual({
      unpaidTaxAdd: 5,
      refundCredit: 0,
    });
    expect(harvestResidualSettlement(Infinity, 0)).toEqual({
      unpaidTaxAdd: 0,
      refundCredit: 0,
    });
    expect(harvestResidualSettlement(-Infinity, 5)).toEqual({
      unpaidTaxAdd: 5,
      refundCredit: 0,
    });
  });
});

describe("review pass 7 entry validation", () => {
  const stamps = { apiContractVersion: 166, engineVersion: "engine-3" };
  const cloneJson = (v: unknown) => JSON.parse(JSON.stringify(v));
  const A = [{ name: "A", overrides: {} }];

  // A consistent refusal: ok:false at entry, nothing
  // priced, and the payload replay refuses with the
  // identical payload carried.
  const expectConsistentRefusal = (
    result: ReturnType<typeof runRothCompare>,
    reasonPart: string,
  ) => {
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("refused the inputs as passed");
    expect(result.reason).toContain(reasonPart);
    expect(result.scenarios).toEqual([]);
    const wire = JSON.stringify(result.replayPayload);
    const replayed = replayRothCompare(JSON.parse(wire), stamps);
    expect(replayed.ok).toBe(false);
    expect(replayed.scenarios).toEqual([]);
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
    return result;
  };
  const expectExactReplay = (
    result: ReturnType<typeof runRothCompare>,
  ) => {
    const wire = JSON.stringify(result.replayPayload);
    const replayed = replayRothCompare(JSON.parse(wire), stamps);
    expect(replayed.ok).toBe(result.ok);
    expect(replayed.reason).toBe(result.reason);
    for (let i = 0; i < result.scenarios.length; i++) {
      expect(replayed.scenarios[i]!.netCostCents).toBe(
        result.scenarios[i]!.netCostCents,
      );
    }
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
    return replayed;
  };
  const run = (
    b: unknown,
    scenarios: unknown = A,
    baseline: unknown = "A",
    actuals: unknown = null,
    startYear: unknown = 2026,
    prov: unknown = stamps,
  ) =>
    runRothCompare(
      b as never,
      scenarios as never,
      startYear as never,
      baseline as never,
      actuals as never,
      prov as never,
    );
  const base = () => cloneJson(sampleCompareBase());

  test("genuine typed shape prices unchanged and replays exact", () => {
    const result = run(base());
    expect(result.ok).toBe(true);
    // The fictional sample household's pinned figure.
    expect(result.scenarios[0]!.netCostCents).toBe(163454819);
    expectExactReplay(result);
  });

  test("garbage-typed base fields refuse at entry, replay refuses identically", () => {
    const cases: [string, Record<string, unknown>, string][] = [
      ["spending string", { annualSpendingCents: "18000000" }, "base.annualSpendingCents"],
      ["spending boolean", { annualSpendingCents: true }, "base.annualSpendingCents"],
      ["pretax string", { pretaxCents: "150000000" }, "base.pretaxCents"],
      ["heir string", { heirRatePct: "22" }, "base.heirRatePct"],
      ["drawOrder alien", { drawOrder: "roth-first" }, "base.drawOrder"],
      ["drawOrderAfter alien", { drawOrderAfter: "roth-first", drawOrderSwitchAge: 70 }, "base.drawOrderAfter"],
      ["drawOrder comma-spelled", { drawOrder: "pretax,taxable,roth" }, "base.drawOrder"],
      ["drawOrderAfter comma-spelled", { drawOrderAfter: "pretax,taxable,roth", drawOrderSwitchAge: 70 }, "base.drawOrderAfter"],
      ["payTaxFrom alien", { payTaxFrom: "hsa" }, "base.payTaxFrom"],
      ["hsaOwner alien", { hsaOwner: "kid" }, "base.hsaOwner"],
      ["filingStatus alien", { filingStatus: "alien" }, "base.filingStatus"],
      ["filingStatus upper", { filingStatus: "MFJ" }, "base.filingStatus"],
      ["residenceState alien", { residenceState: "CA" }, "base.residenceState"],
      ["survivorWho alien", { survivorEnabled: true, survivorWho: "kid", survivorDeathYear: 2040 }, "base.survivorWho"],
      ["gainsHarvest string", { gainsHarvest: "yes" }, "base.gainsHarvest"],
      ["spouseSoleBeneficiary 1", { spouseSoleBeneficiary: 1 }, "base.spouseSoleBeneficiary"],
      ["ceilings string", { ceilings: "fill12" }, "base.ceilings"],
      ["ceilings number", { ceilings: 12 }, "base.ceilings"],
      ["ceilings array", { ceilings: [12] }, "base.ceilings"],
      ["ceilings bracket string", { ceilings: { ...cloneJson(FILL_12_CEILINGS), bracketTopPct: "12" } }, "base.ceilings.bracketTopPct"],
      ["ceilings ltcg string", { ceilings: { ...cloneJson(FILL_12_CEILINGS), ltcgZeroCap: "yes" } }, "base.ceilings.ltcgZeroCap"],
      ["ceilings buffer string", { ceilings: { ...cloneJson(FILL_12_CEILINGS), acaCliffBufferCents: "500000" } }, "base.ceilings.acaCliffBufferCents"],
      ["tiers object", { taxableTiers: { sharePct: 100, basisPct: 60 } }, "base.taxableTiers"],
      ["tiers string", { taxableTiers: "x" }, "base.taxableTiers"],
      ["tiers entry strings", { taxableTiers: [{ sharePct: "100", basisPct: "60" }] }, "base.taxableTiers[0].sharePct"],
      ["tiers entry null", { taxableTiers: [null] }, "base.taxableTiers[0] is not an object"],
      ["tiers entry number", { taxableTiers: [42] }, "base.taxableTiers[0] is not an object"],
      ["lots entry null", { rothConversionLotsPrimary: [null] }, "base.rothConversionLotsPrimary[0] is not an object"],
      ["lots string year", { rothConversionLotsPrimary: [{ year: "2024", taxableAmountCents: 100000, nontaxableAmountCents: 0 }] }, "base.rothConversionLotsPrimary[0].year"],
      ["lots fractional year", { rothConversionLotsPrimary: [{ year: 2024.5, taxableAmountCents: 100000, nontaxableAmountCents: 0 }] }, "base.rothConversionLotsPrimary[0].year"],
      ["lots amount string", { rothConversionLotsSpouse: [{ year: 2024, taxableAmountCents: "100", nontaxableAmountCents: 0 }] }, "base.rothConversionLotsSpouse[0].taxableAmountCents"],
      ["education string year", { educationStudents: [{ year: "2030", expensesCents: 400000, aotcEligible: true }] }, "base.educationStudents[0].year"],
      ["education fractional year", { educationStudents: [{ year: 2030.5, expensesCents: 400000, aotcEligible: true }] }, "base.educationStudents[0].year"],
      ["education expenses string", { educationStudents: [{ year: 2030, expensesCents: "400000", aotcEligible: true }] }, "base.educationStudents[0].expensesCents"],
    ];
    for (const [, over, part] of cases) {
      expectConsistentRefusal(run({ ...base(), ...over }), part);
    }
    // Sparse tiers: the hole is a null entry, not a throw.
    const sparse: unknown[] = [];
    sparse.length = 2;
    sparse[1] = { sharePct: 100, basisPct: 60 };
    expectConsistentRefusal(
      run({ ...base(), taxableTiers: sparse }),
      "base.taxableTiers[0] is not an object",
    );
  });

  test("non-finite number fields refuse at entry (bounded shapes)", () => {
    for (const k of [
      "annualSpendingCents", "pretaxCents", "heirRatePct",
      "expectedReturnPct", "taxableBasisPct", "inflationPct",
      "ssPrimaryAnnualCents", "acaHouseholdSize",
      "protectMinTaxableCents", "stateRatePct", "rothCents",
      "taxableCents", "hsaCents", "windowStartAge",
    ]) {
      for (const v of [Infinity, NaN]) {
        expectConsistentRefusal(
          run({ ...base(), [k]: v }),
          `base.${k} is neither a finite number nor null`,
        );
      }
    }
    // The marker records what JSON would have laundered.
    const nan = run({ ...base(), annualSpendingCents: NaN });
    expect(nan.replayPayload.base.annualSpendingCents).toBe(
      "NaN (not a finite number)" as never,
    );
    expectConsistentRefusal(
      run(base(), [{ name: "A", overrides: { annualSpendingCents: Infinity } }]),
      "scenarios[0].overrides.annualSpendingCents",
    );
    expectConsistentRefusal(
      run(base(), [{ name: "A", overrides: { ceilings: { bracketTopPct: Infinity, irmaaTierCap: null, ltcgZeroCap: false, acaCliffCap: false, magiCapCents: null } } }]),
      "scenarios[0].overrides.ceilings.bracketTopPct",
    );
    expectConsistentRefusal(
      run({ ...base(), taxableTiers: [{ sharePct: 100, basisPct: NaN }] }),
      "base.taxableTiers[0].basisPct",
    );
  });

  test("garbage scenarios, baseline, startYear, actuals, provenance refuse", () => {
    expectConsistentRefusal(run(base(), [{ name: "A", overrides: { annualSpendingCents: "9000000" } }]), "scenarios[0].overrides.annualSpendingCents");
    expectConsistentRefusal(run(base(), [{ name: 42, overrides: {} }], null), "scenarios[0].name is not a string");
    expectConsistentRefusal(run(base(), [{ overrides: {} }], null), "scenarios[0].name is not a string");
    expectConsistentRefusal(run(base(), [{ name: "A", overrides: null }]), "scenarios[0].overrides is not an object");
    expectConsistentRefusal(run(base(), [{ name: "A" }]), "scenarios[0].overrides is not an object");
    expectConsistentRefusal(run(base(), [{ name: "A", overrides: [] }]), "scenarios[0].overrides is not an object");
    expectConsistentRefusal(run(base(), [null], null), "scenarios[0] is not an object");
    expectConsistentRefusal(run(base(), [["A", {}]], null), "scenarios[0] is not an object");
    expectConsistentRefusal(run(base(), { name: "A", overrides: {} }, null), "scenarios is not an array");
    expectConsistentRefusal(run(base(), "A", null), "scenarios is not an array");
    expectConsistentRefusal(run(base(), null, null), "scenarios is not an array");
    expectConsistentRefusal(run(null), "base is not an object");
    expectConsistentRefusal(run([]), "base is not an object");
    expectConsistentRefusal(run("x"), "base is not an object");
    expectConsistentRefusal(run(base(), A, 42), "baselineName is neither a string nor null");
    expectConsistentRefusal(run(base(), A, { name: "A" }), "baselineName is neither a string nor null");
    expectConsistentRefusal(run(base(), A, "A", null, "2026"), "startYear is not a finite number");
    expectConsistentRefusal(run(base(), A, "A", null, NaN), "startYear is not a finite number");
    expectConsistentRefusal(run(base(), A, "A", null, Infinity), "startYear is not a finite number");
    expectConsistentRefusal(run(base(), A, "A", null, 2026n), "startYear is not a finite number");
    expectConsistentRefusal(
      run(base(), A, "A", { taxReturnInterestCents: "10000", taxReturnQualifiedDividendsCents: null, taxReturnOrdinaryDividendsCents: null, taxReturnYear: 2025 }),
      "taxReturnActuals.taxReturnInterestCents",
    );
    expectConsistentRefusal(run(base(), A, "A", "x"), "taxReturnActuals is neither null nor an object");
    expectConsistentRefusal(run(base(), A, "A", [1, 2]), "taxReturnActuals is neither null nor an object");
    expectConsistentRefusal(
      run(base(), A, "A", { taxReturnInterestCents: NaN, taxReturnQualifiedDividendsCents: null, taxReturnOrdinaryDividendsCents: null, taxReturnYear: 2025 }),
      "taxReturnActuals.taxReturnInterestCents",
    );
    expectConsistentRefusal(
      run(base(), A, "A", { taxReturnInterestCents: 1, taxReturnQualifiedDividendsCents: null, taxReturnOrdinaryDividendsCents: null, taxReturnYear: 2025.5 }),
      "taxReturnActuals.taxReturnYear",
    );
    expectConsistentRefusal(
      run(base(), A, "A", null, 2026, { apiContractVersion: "166", engineVersion: 3 }),
      "provenance.apiContractVersion is not an integer",
    );
    expectConsistentRefusal(run(base(), A, "A", null, 2026, "engine-3"), "provenance is not an object");
    expectConsistentRefusal(
      run(base(), A, "A", null, 2026, { apiContractVersion: NaN, engineVersion: "engine-3" }),
      "provenance.apiContractVersion is not an integer",
    );
    expectConsistentRefusal(
      run(base(), A, "A", null, 2026, { apiContractVersion: 166.5, engineVersion: "engine-3" }),
      "provenance.apiContractVersion is not an integer",
    );
    expectConsistentRefusal(
      run(base(), A, "A", null, 2026, { apiContractVersion: 166, engineVersion: "" }),
      "provenance.engineVersion is not a non-empty string",
    );
    expectConsistentRefusal(
      run(base(), A, "A", null, 2026, { apiContractVersion: 166 }),
      "provenance.engineVersion is not a non-empty string",
    );
  });

  test("non-JSON values refuse encoded, never throw", () => {
    const bigint = run({ ...base(), annualSpendingCents: 18000000n });
    expectConsistentRefusal(bigint, "base.annualSpendingCents");
    expect(String(bigint.replayPayload.base.annualSpendingCents)).toContain("BigInt");
    expectConsistentRefusal(
      run({ ...base(), annualSpendingCents: () => 18000000 }),
      "base.annualSpendingCents",
    );
    expectConsistentRefusal(
      run({ ...base(), annualSpendingCents: new Date(0) }),
      "base.annualSpendingCents",
    );
    expectConsistentRefusal(
      run({ ...base(), annualSpendingCents: Symbol("x") }),
      "base.annualSpendingCents",
    );
    const cyclic: Record<string, unknown> = { ...base() };
    cyclic.annualSpendingCents = { nested: cyclic };
    expectConsistentRefusal(run(cyclic), "base.annualSpendingCents");
    // A throwing getter refuses with a replay-refused payload.
    const throwing: Record<string, unknown> = { ...base() };
    Object.defineProperty(throwing, "annualSpendingCents", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    const refused = run(throwing);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain("could not be read");
    const wire = JSON.stringify(refused.replayPayload);
    const replayed = replayRothCompare(JSON.parse(wire), stamps);
    expect(replayed.ok).toBe(false);
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
  });

  test("canonicalization-exact shapes still price and replay exact", () => {
    // AOTC mark not exactly true prices not-eligible.
    const aotc = run({
      ...base(),
      educationStudents: [{ year: 2030, expensesCents: 400000, aotcEligible: "yes" }],
    });
    expect(aotc.ok).toBe(true);
    expect(aotc.replayPayload.base.educationStudents).toEqual([
      { year: 2030, expensesCents: 400000, aotcEligible: false },
    ]);
    expectExactReplay(aotc);
    // Unusable schedule steps / IRMAA seeds drop.
    for (const over of [
      { acaHouseholdSchedule: [{ fromYear: 2030, householdSize: "2" }] },
      { irmaaLookbackSeedCents: [{ year: 2024, magiCents: "x", filingStatus: "mfj" }, null] },
    ]) {
      const r = run({ ...base(), ...over });
      expect(r.ok).toBe(true);
      expectExactReplay(r);
    }
    // Partial ceilings with null booleans price defaults.
    const ceilings = run({
      ...base(),
      ceilings: { bracketTopPct: 12, ltcgZeroCap: null, acaCliffCapFamilyOnly: null },
    });
    expect(ceilings.ok).toBe(true);
    expectExactReplay(ceilings);
    // Caller extras (cycle, function, symbol) are dropped.
    const extras: Record<string, unknown> = { ...base() };
    extras.self = extras;
    extras.extraFn = () => 1;
    (extras as Record<symbol, unknown>)[Symbol("x")] = 1;
    const extraRun = run(extras);
    expect(extraRun.ok).toBe(true);
    expect(extraRun.scenarios[0]!.netCostCents).toBe(163454819);
    expectExactReplay(extraRun);
    const ceilingsCycle: Record<string, unknown> = {
      ...base(),
      ceilings: cloneJson(FILL_12_CEILINGS),
    };
    (ceilingsCycle.ceilings as Record<string, unknown>).self =
      ceilingsCycle.ceilings;
    const cycleRun = run(ceilingsCycle);
    expect(cycleRun.ok).toBe(true);
    expectExactReplay(cycleRun);
    // Non-enumerable keys are not carried, as before.
    const nonEnum: Record<string, unknown> = { ...base() };
    Object.defineProperty(nonEnum, "annualSpendingCents", {
      enumerable: false,
      value: 1,
    });
    const nonEnumRun = run(nonEnum);
    expect(nonEnumRun.ok).toBe(true);
    expect(nonEnumRun.replayPayload.base.annualSpendingCents).toBeNull();
    expectExactReplay(nonEnumRun);
    // Shared overrides object across scenarios.
    const shared = { annualSpendingCents: 9000000 };
    const sharedRun = run(base(), [
      { name: "A", overrides: shared },
      { name: "B", overrides: shared },
    ]);
    expect(sharedRun.ok).toBe(true);
    expectExactReplay(sharedRun);
    // Provenance getter read exactly once.
    let calls = 0;
    const prov: Record<string, unknown> = { engineVersion: "engine-3" };
    Object.defineProperty(prov, "apiContractVersion", {
      enumerable: true,
      get() {
        calls++;
        return calls === 1 ? 166 : 999;
      },
    });
    const provRun = run(base(), A, "A", null, 2026, prov);
    expect(provRun.ok).toBe(true);
    expect(calls).toBe(1);
    expectExactReplay(provRun);
  });

  test("a finite shape pricing fails inside the engine refuses, replay same refusal", () => {
    const result = run({ ...base(), inflationPct: -100 });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("pricing failed inside the engine");
    expect(result.scenarios).toEqual([]);
    const wire = JSON.stringify(result.replayPayload);
    const replayed = replayRothCompare(JSON.parse(wire), stamps);
    expect(replayed.ok).toBe(false);
    expect(replayed.reason).toBe(result.reason);
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
  });
});

// Review pass 10, SHOULD-1: provenance is
// both-null-or-both-set. A missing stamp used to record a
// "<missing>" marker — a non-empty string replay priced as
// an engine stamp when no expected stamps were supplied,
// so a partial-provenance entry refusal priced on replay.
// Now the missing stamp records null and replay validation
// refuses the mixed-null pair before any expected-stamps
// comparison: the refusal is consistent, identical payload
// carried, WITH and WITHOUT expected stamps, for both
// mixed orientations.
describe("review pass 10 provenance both-null-or-both-set", () => {
  const stamps = { apiContractVersion: 166, engineVersion: "engine-3" };
  const run = (prov: unknown) =>
    runRothCompare(
      sampleCompareBase(),
      [{ name: "A", overrides: {} }],
      2026,
      "A",
      null,
      prov as never,
    );

  // Entry refusal whose payload replay refuses identically
  // with expected stamps AND with none (the no-stamps leg
  // is the one that priced before the fix).
  const expectConsistentRefusalBothWays = (
    result: ReturnType<typeof runRothCompare>,
    reasonPart: string,
  ) => {
    expect(result.ok).toBe(false);
    expect(result.reason).toContain(reasonPart);
    expect(result.scenarios).toEqual([]);
    const wire = JSON.stringify(result.replayPayload);
    for (const replayed of [
      replayRothCompare(JSON.parse(wire), stamps),
      replayRothCompare(JSON.parse(wire)),
      replayRothCompare(JSON.parse(wire), null),
    ]) {
      expect(replayed.ok).toBe(false);
      expect(replayed.scenarios).toEqual([]);
      expect(replayed.reason).toContain("provenance is malformed");
      expect(replayed.reason).toContain("both null or both set");
      expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
    }
    return result;
  };

  test("partial provenance refuses at entry, replay refuses with and without expected stamps", () => {
    // Missing engineVersion: records {166, null}.
    const missingEngine = expectConsistentRefusalBothWays(
      run({ apiContractVersion: 166 }),
      "provenance.engineVersion is not a non-empty string",
    );
    expect(missingEngine.replayPayload.provenance.apiContractVersion).toBe(166);
    expect(missingEngine.replayPayload.provenance.engineVersion).toBeNull();
    // Null engineVersion: same mixed pair, same refusal.
    const nullEngine = expectConsistentRefusalBothWays(
      run({ apiContractVersion: 166, engineVersion: null }),
      "provenance.engineVersion is not a non-empty string",
    );
    expect(nullEngine.replayPayload.provenance.engineVersion).toBeNull();
    // Missing apiContractVersion: records {null, "engine-3"}
    // — the other mixed orientation.
    const missingApi = expectConsistentRefusalBothWays(
      run({ engineVersion: "engine-3" }),
      "provenance.apiContractVersion is not an integer",
    );
    expect(missingApi.replayPayload.provenance.apiContractVersion).toBeNull();
    expect(missingApi.replayPayload.provenance.engineVersion).toBe("engine-3");
    // Null apiContractVersion: same orientation.
    expectConsistentRefusalBothWays(
      run({ apiContractVersion: null, engineVersion: "engine-3" }),
      "provenance.apiContractVersion is not an integer",
    );
    // Integer provenance (a non-object): records {166, null}.
    const integerProv = expectConsistentRefusalBothWays(
      run(166),
      "provenance is not an object",
    );
    expect(integerProv.replayPayload.provenance.apiContractVersion).toBe(166);
    expect(integerProv.replayPayload.provenance.engineVersion).toBeNull();
  });

  test("doctored mixed-null payload refuses on replay, both orientations, with and without expected stamps", () => {
    const genuine = run(stamps);
    expect(genuine.ok).toBe(true);
    const wire = JSON.stringify(genuine.replayPayload);
    for (const doctor of [
      (p: Record<string, any>) => { p.provenance.engineVersion = null; },
      (p: Record<string, any>) => { p.provenance.apiContractVersion = null; },
    ]) {
      const doctored = JSON.parse(wire);
      doctor(doctored);
      for (const replayed of [
        replayRothCompare(JSON.parse(JSON.stringify(doctored)), stamps),
        replayRothCompare(JSON.parse(JSON.stringify(doctored))),
      ]) {
        expect(replayed.ok).toBe(false);
        expect(replayed.scenarios).toEqual([]);
        expect(replayed.reason).toContain("both null or both set");
        expect(JSON.stringify(replayed.replayPayload)).toBe(
          JSON.stringify(doctored),
        );
      }
    }
  });

  test("both-null provenance prices unasserted and replays exact; both-set unchanged", () => {
    for (const prov of [undefined, null, {}, { apiContractVersion: null, engineVersion: null }]) {
      const result = run(prov);
      expect(result.ok).toBe(true);
      expect(result.replayPayload.provenance.apiContractVersion).toBeNull();
      expect(result.replayPayload.provenance.engineVersion).toBeNull();
      const wire = JSON.stringify(result.replayPayload);
      const replayed = replayRothCompare(JSON.parse(wire));
      expect(replayed.ok).toBe(true);
      expect(replayed.scenarios[0]!.netCostCents).toBe(
        result.scenarios[0]!.netCostCents,
      );
      expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
      // Asserting stamps against an unasserted payload
      // still refuses as a mismatch, payload carried.
      const asserted = replayRothCompare(JSON.parse(wire), stamps);
      expect(asserted.ok).toBe(false);
      expect(JSON.stringify(asserted.replayPayload)).toBe(wire);
    }
    const bothSet = run(stamps);
    expect(bothSet.ok).toBe(true);
    const wire = JSON.stringify(bothSet.replayPayload);
    const replayed = replayRothCompare(JSON.parse(wire), stamps);
    expect(replayed.ok).toBe(true);
    expect(JSON.stringify(replayed.replayPayload)).toBe(wire);
  });
});
