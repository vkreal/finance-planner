// Roth Conversion tax engine — the single implementation shared by
// the Roth Conversion view (client, via "@space/server/*") and the
// server-side accuracy fixtures (server/src/taxFixtures.ts), so the
// numbers the fixtures pin are computed by the exact code the user
// sees. Pure functions only: no React, no DOM, no server APIs.
//
// All money is in DOLLARS (the law table's units). The view stores
// its inputs in cents like the Retirement calc and converts at the
// boundary.
//
// Year loop order (per the design): RMD from the prior Dec 31
// pre-tax balance → conversion (the fill decision) → Social
// Security taxable amount by the IRC §86 provisional-income
// formula → taxable income after the year's deduction — the
// greater of the standard deduction (with age-65+ add-ons)
// and the household's itemized total (its SALT component
// capped at the year's §164(b)(7) cap), plus the OBBBA senior
// deduction on top of either side → federal tax with
// long-term gains stacked on top of ordinary income → NIIT →
// IRMAA tier from MAGI (the surcharge PAID in a year is set by
// MAGI two years earlier) → ACA premium credit for marketplace
// years → balances grown at the plan's blended real return, with
// spending drawn RMD-cash first, then from the three buckets in
// the plan's draw order, and taxes + IRMAA paid from Taxable by default (protected
// to the protect-minimum) or withheld from the conversion.
//
// Today's-dollars convention (per-calendar-year law tables,
// T1): each priced year uses its own calendar year's law row;
// a year beyond the newest published row carries that row
// forward, so its indexed figures stay constant in real terms.
// NON-indexed figures (Social Security thresholds, NIIT
// thresholds, the top IRMAA tier floor through 2028, the
// OBBBA senior-deduction amount and phase-out start) deflate
// at the inflation input for each year the priced year runs
// past the row it prices under — see deflationFactor.

import {
CHARITABLE_CEILING,
DEDUCTION_2026,
SENIOR_DEDUCTION,
SS_THRESHOLDS,
acaTableFor,
fplFor,
fullRetirementAgeMonths,
jointDivisor,
lawForYear,
lawProvenanceForYear,
rmdAgeForBirthYear,
saltScheduleForYear,
ssBenefitFactor,
survivorReductionFactor,
uniformDivisor,
type FilingStatus,
type LawProvenance,
type YearLaw,
} from "./taxLaw";
import { applyLossLedger, capitalLossAllowanceCap } from "./lossLedger";
import {
  reinvestYieldIntoTiers,
  sellFromTiers,
  type TierLedgerEntry,
  type TierLedgerSnapshotEntry,
} from "./tierLedger";

export type { FilingStatus };

// HARVEST RESIDUAL SETTLEMENT (core engine review
// 2026-11-21, S-2): how a harvest tax-delta fixed point's
// signed residual settles against the debit chain's unpaid
// remainder. residualDollars = priced delta − assumed
// (paid-against) delta; chainUnpaidDollars = the part of
// the assumed delta even the Roth leg could not cover.
// The year's true unpaid harvest tax is chainUnpaid +
// residual: the chain paid (assumed − chainUnpaid) against
// a priced liability of (assumed + residual). Within the
// iteration's 1¢ tolerance the residual is rounding dust
// and settles exactly as before (the chain remainder joins
// unpaid tax, nothing else moves). Beyond it: a positive
// residual is underpaid priced tax and joins unpaid tax in
// full; a negative residual first offsets the chain
// remainder and any excess is an overpayment refunded into
// Taxable at 100% basis, like the harvest-credit inflow.
// Pure and exported so the non-converged accounting is
// pinned directly — no march shape is known to reach a
// >1¢ residual (the delta map is a contraction), which is
// exactly why the accounting must not depend on reaching
// one to be correct.
export function harvestResidualSettlement(
  residualDollars: number,
  chainUnpaidDollars: number,
): { unpaidTaxAdd: number; refundCredit: number } {
  // Non-finite guard (review pass 6, NICE-1): a NaN or
  // infinite component is not a settlement amount — it
  // settles as the $0 it can be priced as, so neither the
  // unpaid-tax add nor the refund credit can come back
  // NaN or infinite. Finite inputs settle exactly as
  // before.
  const residual = Number.isFinite(residualDollars) ? residualDollars : 0;
  const chainUnpaid = Number.isFinite(chainUnpaidDollars)
    ? Math.max(0, chainUnpaidDollars)
    : 0;
  if (Math.abs(residual) <= 0.01) {
    return { unpaidTaxAdd: r2(chainUnpaid), refundCredit: 0 };
  }
  const net = r2(chainUnpaid + residual);
  return net >= 0
    ? { unpaidTaxAdd: net, refundCredit: 0 }
    : { unpaidTaxAdd: 0, refundCredit: r2(-net) };
}

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Gross-up of a withheld distribution with a Rule-of-55 shelter
// (Engine Review C9, Build 1 fix 1 — MUST 2): the distribution is
// tax + penalty, and the §72(t) penalty is 10% of the INELIGIBLE
// part of the distribution only — the part beyond the eligible
// share `shelter` (conversion dollars sourced from eligible
// employer-plan money whose separation gate passes; §72(t)(2)(A)(v)
// shelters a distribution from an employer plan after separation
// in/after the year the owner turns 55, and the withheld part of a
// conversion is a distribution from the distributing plan). Given
// tax-to-pay W, shelter E, capacity H (the most the conversion can
// distribute):
//   W ≤ E → penalty 0, distribution W
//   W > E → penalty (W − E)/9, distribution W + penalty
//   distribution > H → distribution H, penalty 10% × max(0, H − E),
//     tax H − penalty.
// With E = 0 this is exactly the pre-fix gross-up (penalty W/9),
// so unanswered eligibility prices bit-identically. `tax` +
// `penalty` is the distribution to within a cent of rounding.
// The opening and top-up gross-ups each round separately, so
// their sum can sit a cent off the final federal tax ÷ 9,
// either way (the 2027 W1-B2 control prices a cent below it).
function grossUpWithheld(
  taxToPay: number,
  shelter: number,
  capacity: number,
): { tax: number; penalty: number; total: number } {
  const e = Math.max(0, shelter);
  const h = Math.max(0, capacity);
  const w = Math.max(0, taxToPay);
  const wantPenalty = w <= e ? 0 : r2((w - e) / 9);
  const wantTotal = w + wantPenalty;
  if (wantTotal <= h + 0.005) {
    return { tax: w, penalty: wantPenalty, total: wantTotal };
  }
  // Capacity binds: the whole capacity is the distribution —
  // penalty 10% of its ineligible part, the other part tax
  // (the rounding-dust mirror of the pre-fix overflow branch:
  // with E = 0 this is penalty = 10% of the capacity, tax the
  // other 90%, exactly as before).
  const cappedPenalty = h <= e ? 0 : r2((h - e) * 0.1);
  return { tax: h - cappedPenalty, penalty: cappedPenalty, total: h };
}

/* ---------------- Social Security (IRC §86) ---------------- */

export function ssTaxableAmount(
  benefits: number,
  provisionalIncome: number,
  filingStatus: FilingStatus,
  deflationFactor: number,
): number {
  if (benefits <= 0) return 0;
  const t = SS_THRESHOLDS[filingStatus];
  const t1 = t.first * deflationFactor;
  const t2 = t.second * deflationFactor;
  if (provisionalIncome <= t1) return 0;
  if (provisionalIncome <= t2) {
    return Math.min(0.5 * benefits, 0.5 * (provisionalIncome - t1));
  }
  const base = Math.min(0.5 * benefits, 0.5 * (t2 - t1));
  return Math.min(0.85 * benefits, base + 0.85 * (provisionalIncome - t2));
}

/* ---------------- One year's federal pricing ---------------- */

export type PriceYearInput = {
  // Calendar year being priced (selects the law row: the year's
  // own published row, or the newest published row carried
  // forward for a year beyond the table).
  calendarYear: number;
  filingStatus: FilingStatus;
  agePrimary: number;
  ageSpouse: number | null;
  otherOrdinary: number;
  rmd: number;
  conversion: number;
  extraPreTaxDraw: number;
  // Rule-of-55 eligibility for the pre-tax spending draw
  // (Engine Review C9, Build 1 fix 1 — SHOULD 2): the eligible
  // 401(k) balance and separation age per owner — the SAME four
  // inputs the plan march carries on RothPlanInputs — plus the
  // draw's per-owner split (extraPreTaxDrawPrimary /
  // extraPreTaxDrawSpouse), which the caller supplies when it
  // knows which pool the draw came from. The eligible balances
  // are the balances the draw ARRIVES with: the caller's
  // draw-time remainders, after the year's earlier pre-tax
  // outflows (RMD, then conversion) consumed eligible dollars
  // first — pricePlaygroundYear replicates the march's
  // RMD-then-conversion ledger for them. All six optional —
  // absent = the pre-fix pricing, bit-identical: the draw
  // prices as ordinary income with no penalty and no flag.
  // When the caller supplies them, priceYear prices the §72(t)
  // penalty on the draw's ineligible share exactly as the
  // march's draw loop does (per-owner own-age test,
  // eligible-first shelter, separation-age gate) and reports it
  // beside the tax — NEVER inside federalTax, so the march's
  // priceWith calls (which never pass these fields) are
  // untouched and no penalty can double-count with the draw
  // loop's own. Without the per-owner split the draw cannot be
  // attributed, so it prices $0 penalty with the flag set when
  // it is pre-59½ (unknown, not a computed $0).
  // MUST-SUM CONTRACT (C9 fix 4 — SHOULD 1): the per-owner
  // split MUST sum to extraPreTaxDraw. The attributed total is
  // clamped to the draw, primary-first, so an over-split never
  // prices a penalty on money never drawn; any unattributed
  // remainder of the draw is treated as unanswered — the flag
  // is set on a pre-59½ year, exactly as in the no-split case
  // — rather than silently pricing $0 on it. A $0/$0 split on
  // a pre-59½ draw therefore collapses onto the no-split case
  // (flag true). priceYear takes the eligible balances at face
  // value: it has no pre-tax balance input, so an eligible
  // balance larger than the pool it came from cannot be
  // clamped here (the march and the Playground clamp at their
  // own ledgers); the caller passes the draw-time remainders.
  pretax401kEligiblePrimary?: number | null;
  pretax401kEligibleSpouse?: number | null;
  separationAgePrimary?: number | null;
  separationAgeSpouse?: number | null;
  extraPreTaxDrawPrimary?: number;
  extraPreTaxDrawSpouse?: number;
  ssBenefits: number;
  taxExemptInterest: number;
  ltcg: number;
  // Taxable yield income (TAXABLE YIELDS build; all optional —
  // absent / 0 = the pre-yield pricing, bit-identical):
  // · interestIncome: taxable interest for the year. It joins
  //   the ORDINARY stack (taxed at ordinary rates, first in the
  //   stack order the plan engine settles — it is part of the
  //   fill base, so fills and draws shrink around it), counts
  //   in AGI / MAGI / ACA MAGI and in the §86 provisional
  //   income, and IS in the NIIT base: §1411(c)(1)(A)(i) puts
  //   gross interest in net investment income.
  // · ordinaryDividends: NON-qualified dividends for the year.
  //   They join the ORDINARY stack exactly as interestIncome
  //   does, and are likewise in the NIIT base (§1411(c)(1)(A)(i)
  //   puts gross dividends in net investment income, qualified
  //   or not).
  // · qualifiedDividends: qualified dividends for the year.
  //   They ride the GAINS stack exactly as ltcg does — the
  //   same 0% / 15% / 20% staircase stacked on ordinary income,
  //   and the same NIIT base (the engine's NIIT is min(NII,
  //   MAGI over the threshold) — see the NIIT step in priceYear).
  interestIncome?: number;
  ordinaryDividends?: number;
  qualifiedDividends?: number;
  // Capital-loss allowance (IRC §1211(b); optional — absent /
  // 0 = the pre-allowance pricing, bit-identical): the part of
  // a net capital loss (already netted against the year's
  // gains by the caller — the gains stack above carries only
  // the priced, non-negative gain) that offsets ORDINARY
  // income this year, up to $3,000. It subtracts from AGI
  // (and therefore from MAGI / ACA MAGI, the §86 provisional
  // income, and taxable income) exactly as the Form 1040
  // capital-loss line does; it is NOT part of the gains stack.
  // It DOES reduce the §1411 NIIT base (round-7 R7-2): an
  // allowable net capital loss nets against the year's other
  // investment income in the base, floored at $0. The
  // single-year Playground pricer passes it for its typed
  // sale year; the plan engine passes it in a year its
  // capital-loss carryforward ledger is active (T4), where
  // the allowance is the ledger's own priced figure for the
  // year — a plan with no banked loss never passes it, so
  // its pricing is unchanged.
  capitalLossAllowance?: number;
  inflationPct: number;
  stateRatePct: number;
  // State of residence (T3 build; optional — absent / null /
  // "other" = the pre-T3 pricing, bit-identical): "WA" prices
  // the state tax under Washington's capital-gains excise
  // (RCW 82.87) INSTEAD of the flat stateRatePct — the flat
  // rate is the fallback for any state with no rules layer,
  // and the two never stack. The excise base is the year's
  // Washington-allocated long-term capital gains: in this
  // engine, the `ltcg` input itself (realized gains from
  // taxable-account sales, plus any injected sale gain).
  // Qualified dividends are NOT capital gains and never enter
  // the base; neither do retirement-account distributions
  // (RMDs, conversions, pre-tax draws) or Social Security —
  // assets held in retirement accounts are exempt under RCW
  // 82.87.050(3), and those flows never reach `ltcg`.
  residenceState?: "WA" | "other" | null;
  // Itemized deductions (T5 build; all optional — absent /
  // 0 = no itemized amount entered, and with all four absent
  // the year's deduction is the standard side exactly as
  // before this build, bit-identical): the household's
  // itemized components for the year, kept SEPARATE — never
  // one lump — because the SALT component is capped on its
  // own (IRC §164(b)(7), the year's law row) and the T7 AMT
  // build needs to know which dollars are SALT to add them
  // back. Each priced year takes the GREATER of its standard
  // deduction (base + age-65+ add-ons) and the itemized
  // total (the four components, with the SALT component
  // capped); the OBBBA senior deduction then applies on top
  // of whichever side wins — §151(d)(5)(C) allows it whether or not
  // the filer itemizes. The components are the household's
  // own figures as it knows them: the state and local taxes
  // ENGINE prices (T3) are not re-entered here — this input
  // is taxes PAID, entered by the household.
  itemizedMortgageInterest?: number;
  itemizedSaltPaid?: number;
  // Charitable contributions — THE one charitable input
  // (T5): it is a component of the federal itemized total
  // AND, on the Washington path, the donations figure the
  // RCW 82.87.080 charitable deduction prices from (fed to
  // waCapitalGainsTax as its donations). There is no second
  // charitable input anywhere: before this build the WA
  // deduction read a WA-only field (waCharitableDonations);
  // that field is gone and this one input serves both.
  itemizedCharitable?: number;
  itemizedOther?: number;
  // Washington excise base override (T4; optional — absent =
  // the excise prices on `ltcg`, bit-identical to before):
  // when present, the WA path prices on THIS figure instead
  // of the (possibly netted) `ltcg`. The figure is the
  // year's gross realized long-term gains MINUS the
  // Washington-attributable part of the federal loss
  // carryforward the year's gains actually absorbed
  // (build v101, round-14 fix F4): RCW 82.87.040(3) bars
  // carrying a NEGATIVE Washington amount forward, but it
  // also provides that a federal loss carryforward directly
  // attributable to losses from sales or exchanges allocated
  // to Washington under RCW 82.87.100 IS included in the
  // calculation of adjusted capital gain to the extent it is
  // included in the federal net long-term capital gain
  // computation — and RCW 82.87.020(1)(c)–(e) adds back only
  // the carryovers from non-Washington, exempt, and pre-2022
  // sales, never a Washington-allocated one. So only the
  // Washington-attributable absorbed part reduces the base;
  // the rest of the federal netting never touches the
  // excise, and with no Washington-attributable carryforward
  // entered the base is the gross gains exactly as before.
  // Only the plan engine (and the work-years roll, through
  // the same ledger transform) passes it, and only in a year
  // its loss ledger is active.
  waGainsBase?: number;
  // Education credits (T6 build; optional — absent / null /
  // empty = no education expenses entered, no credits price,
  // bit-identical to before): the year's students, each with
  // their qualified education expenses for the year and the
  // household's own mark of whether that student is eligible
  // for the American Opportunity Tax Credit. The engine
  // prices the §25A credit math and phase-outs on these
  // figures only — it never judges enrollment eligibility,
  // and it never infers expenses from any other input (not
  // from 529 balances, not from the college-years span).
  // Priced by educationCreditsFor below: the AOTC per
  // eligible student, the Lifetime Learning Credit per
  // return over the remaining students' expenses, the
  // statutory coordination (the same student's expenses
  // never support both credits) with the better of the two
  // statutory allocations taken, the §25A(d) phase-out on
  // the year's AGI, the nonrefundable portion applied
  // against the year's income tax (never below $0, and
  // never against the NIIT — the Form 1040 ordering), and
  // the refundable AOTC portion reported separately.
  educationStudents?: EducationStudent[] | null;
};

// One student's qualified education expenses for a priced
// year (T6; IRC §25A). `expenses` is the student's qualified
// expenses in dollars; `aotcEligible` is the household's own
// mark that this student may claim the American Opportunity
// Tax Credit (the engine prices credit math and phase-outs,
// not eligibility — the four-year limit, enrollment, and
// program rules are the household's to judge, exactly as the
// mark records). A student not marked eligible prices only
// into the Lifetime Learning Credit pool.
export type EducationStudent = {
  expenses: number;
  aotcEligible: boolean;
};

// A plan-level education entry (T6): one student's
// qualified expenses for ONE calendar year of the plan.
// The plan carries a list of these — per student and per
// year, never one household lump — and the march prices
// each year's entries in that year only. An entry is
// never inferred: no entry for a year means no expenses
// that year and no credit, whatever the plan's 529
// balances or college-years span say.
export type EducationStudentYear = EducationStudent & {
  year: number; // calendar year the expenses belong to
};

export type BracketLayer = {
  ratePct: number;
  // Taxable-ordinary-income span this layer covers.
  from: number;
  to: number | null; // null = the top (37%) bracket, no ceiling
  amount: number; // dollars of ordinary income taxed in this layer
  tax: number;
};

/* State-tax provenance (Engine Review 3, E3-S2) — how a
   year's stateTax was priced. The flat-rate path is an
   ESTIMATE: the caller-supplied rate on federal taxable
   income, with no state rules behind it. */
export type StateTaxKind = "wa-excise" | "flat-rate-estimate";

export type StateTaxProvenance = {
  kind: StateTaxKind;
  // The residence the year priced under (null when none was
  // supplied — the flat-rate path either way).
  residenceState: "WA" | "other" | null;
  // The caller-supplied flat rate (percent) on the estimate
  // path; null on the Washington excise path, where the
  // flat rate is ignored entirely.
  ratePct: number | null;
  // One plain sentence naming the basis, for display
  // wherever the state tax is surfaced.
  note: string;
};

export type PriceYearResult = {
  provisionalIncome: number;
  ssTaxable: number;
  agi: number;
  magi: number;
  // "Show the math" intermediates — the engine's own breakdown
  // of the figures above, exposed for display only. Every value
  // here is computed in the same pass as the totals it feeds;
  // nothing downstream re-derives them.
  baseStandardDeduction: number;
  age65AddonTotal: number;
  count65: number;
  ordinaryTaxableIncome: number;
  gainsInTaxableIncome: number;
  bracketLayers: BracketLayer[];
  gainsAt0: number;
  gainsAt15: number;
  gainsAt20: number;
  // ACA household income (§36B): AGI + tax-exempt interest + the
  // NON-taxable portion of Social Security. Distinct from the
  // IRMAA MAGI above, which does not add back untaxed benefits.
  acaMagi: number;
  standardDeduction: number;
  seniorDeduction: number;
  // Itemized deduction (T5): the year's itemized total AFTER
  // the §164(b)(7) cap on its SALT component ($0 when no
  // itemized inputs are entered), the SALT amount allowed
  // after that cap, the cap itself as it applied to this
  // year (the law row's cap after its modified-AGI
  // phase-down and today's-dollars deflation), and which
  // side of the greater-of comparison the year's deduction
  // took ("standard" on a tie — the dollars are the same).
  // `deductions` below is max(standardDeduction,
  // itemizedDeduction) + seniorDeduction: the senior
  // deduction applies on top of either side (§151(d)(5)(C)).
  itemizedDeduction: number;
  itemizedSaltAllowed: number;
  itemizedSaltCap: number;
  // 2026 deduction trio (Pub. L. 119-21; law years 2026+
  // only — all three are $0 under the 2025 law row):
  // the charitable amount allowed inside the itemized
  // total after the §170(b)(1)(I) floor (the entered
  // charitable input minus 0.5% of the contribution base
  // — the year's AGI floored at $0 — floored at $0;
  // equal to the entered input whenever the floor does
  // not apply), the §68 reduction taken off the
  // otherwise-allowable itemized total (already reflected
  // in itemizedDeduction above), and the §170(p)
  // non-itemizer charitable deduction actually applied —
  // $0 unless the standard side won, in which case it sits
  // BELOW the line (§63(b)(4): a deduction FROM AGI in
  // determining taxable income for a non-itemizer; §62 does
  // not list it, so it is never an AGI adjustment): agi /
  // magi / acaMagi are NOT reduced by it, and it IS inside
  // `deductions` below as part of the standard side's total.
  itemizedCharitableAllowed: number;
  section68Reduction: number;
  nonItemizerCharitableDeduction: number;
  deductionTaken: "standard" | "itemized";
  deductions: number;
  taxableIncome: number;
  // The year's taxable income computed WITHOUT the
  // §1211(b) capital-loss allowance the caller passed —
  // the Capital Loss Carryover Worksheet's utilization
  // base: agi − deductions + the allowance, floored at
  // $0, struck from the UNFLOORED taxable income so a
  // year whose taxable income is $0 only because the
  // allowance (or the deductions) drove it below zero
  // still reads the true figure the allowance had to
  // offset. The plan march's loss ledger reconciles its
  // carry-out against this figure (see applyLossLedger):
  // only the part of the claimed allowance up to this
  // amount is treated as used. Equals taxableIncome
  // whenever no allowance was passed.
  taxableIncomeBeforeLossAllowance: number;
  ordinaryTax: number;
  ltcgTax: number;
  niit: number;
  federalTax: number;
  stateTax: number;
  // Early-withdrawal penalty on the pre-tax spending draw
  // (Engine Review C9, Build 1 fix 1 — SHOULD 2): the §72(t)
  // penalty on input.extraPreTaxDraw's ineligible share
  // (per-owner own-age test, eligible-first shelter,
  // separation-age gate — the march's draw-loop semantics),
  // $0 whenever the draw was fully sheltered, absent, or
  // post-59½, and $0 with the flag below when the eligibility
  // was unanswered or the draw unattributed. NEVER inside
  // federalTax above — it is an additional tax liability
  // reported beside the tax, exactly as the march's year
  // penalty sits beside its federal tax. The march's own
  // priceWith calls never pass the eligibility facts, so this
  // is $0 / false on every march pricing.
  earlyWithdrawalPenalty: number;
  // True exactly when this pricing priced a pre-59½ pre-tax
  // spending draw while the drawing owner's eligibility was
  // unanswered (no eligible balance entered for that owner)
  // or the draw's per-owner split was not supplied — so the
  // $0 penalty above is UNKNOWN, not a computed $0. False
  // when every pre-59½ pre-tax draw was priced with the
  // eligibility answered, and false in every year with no
  // pre-59½ pre-tax draw.
  earlyWithdrawalEligibilityUnknown: boolean;
  // Law provenance (Engine Review 3, E3-S1): the law row
  // this year actually priced under, and whether it was the
  // year's own published row — see lawProvenanceForYear in
  // taxLaw.ts. A carried-forward year is a projection under
  // today's law, never published law for that year; a
  // carried-backward year prices on the earliest published
  // row, never a later year's law. Pure metadata: no priced
  // figure moves.
  lawProvenance: LawProvenance;
  // State-tax provenance (Engine Review 3, E3-S2): HOW the
  // stateTax above was priced, so a flat-rate figure can
  // never be read as an exact state return. "wa-excise" is
  // Washington's capital-gains excise (RCW 82.87), priced
  // INSTEAD of the flat rate — the two never stack.
  // "flat-rate-estimate" is the caller-supplied stateRatePct
  // applied to federal taxable income: an ESTIMATE only.
  // Other states may differ in taxable-income definitions,
  // deductions, credits, retirement-income exclusions, and
  // marginal rates, and no rate is ever auto-assigned — a
  // caller that supplies no rate prices 0% (no state tax),
  // never a default state's rate.
  stateTaxProvenance: StateTaxProvenance;
  // Washington excise breakdown (T3): the year's WA-allocated
  // long-term gains entering the excise base (max(0, ltcg) —
  // or max(0, waGainsBase) when the caller supplies the
  // ledger-adjusted base (T4; build v101: the gross gains
  // minus the Washington-attributable carryforward the gains
  // absorbed); a net loss year enters $0 — a negative
  // Washington amount carries nothing forward, RCW
  // 82.87.040(3)), the standard
  // deduction and charitable deduction applied, and the
  // taxable Washington capital gains the tiered rate priced.
  // All $0 on the flat-rate path (any residence other than
  // WA).
  waGains: number;
  waStandardDeduction: number;
  waCharitableDeduction: number;
  waTaxableGains: number;
  // Education credits (T6; all $0 / "none" when no education
  // expenses are entered): the year's §25A credits under the
  // better of the two statutory allocations (see
  // educationCreditsFor) — the tentative American
  // Opportunity Credit after its phase-out (per eligible
  // student, summed), the tentative Lifetime Learning
  // Credit after its phase-out, the choice taken ("aotc"
  // when the winning allocation claims the AOTC for the
  // eligible students, "llc" when the winning allocation
  // claims only the LLC, "none" when no credit prices),
  // the nonrefundable portion APPLIED against the year's
  // income tax (the tentative nonrefundable credit capped
  // at the year's ordinary + capital-gains tax, so the
  // federal tax never falls below the NIIT through this
  // credit), and the refundable AOTC portion — reported
  // separately, never netted into federalTax: a plan's
  // score credits it like the ACA premium credit, so a
  // low-liability year cannot silently drop it.
  educationAotc: number;
  educationLlc: number;
  educationChoice: "aotc" | "llc" | "none";
  educationNonrefundable: number;
  educationRefundable: number;
  // Alternative minimum tax (T7; IRC §55, priced by amtFor):
  // the year's alternative minimum taxable income (regular
  // taxable income plus the core-scope add-backs — the SALT
  // deduction actually taken in an itemized year, the
  // standard deduction in a standard year, and the §151(d)(5)(C)
  // senior deduction in either year), the §55(d)
  // exemption after its phase-out, the tentative minimum
  // tax (the 26% / 28% rates with the preferential 0% /
  // 15% / 20% rates preserved on the gains stack), and the
  // AMT owed — the excess of the tentative tax over the
  // year's regular income tax, never below $0. The owed
  // amount is INSIDE federalTax above (federalTax = regular
  // income tax after nonrefundable credits + NIIT + AMT);
  // these lines name the component. All $0 (with amti and
  // amtExemption still priced) in every year the tentative
  // tax does not exceed the regular tax.
  amti: number;
  amtExemption: number;
  amtTentativeTax: number;
  amtOwed: number;
  // Marginal ordinary bracket rate (%) on the next dollar of
  // ordinary taxable income.
  marginalBracketPct: number;
  irmaaTier: number;
};

// Integer-cents bracket walk (C2-S2): every bracket top is a whole
// dollar, so each layer's amount is an exact integer number of cents
// once the taxable amount is rounded to cents a single time. Each
// layer's tax is rounded half-up in exact integer arithmetic —
// Math.floor((amountCents * ratePct + 50) / 100) — so the layers sum
// exactly to ordinaryTax by construction. The previous float walk
// rounded a layer up and the running total down at exact half-cent
// ties (2025 MFJ ordinaryTi $626,325.50: layer $43,846.43 against a
// $158,308.42 total; 2026 MFJ $640,575.50 the same shape), and the
// comment at the call site claiming an exact sum was false there.
// In the reproduction grid this walk moves ordinaryTax by 1¢ only in the
// four exact-tie cases (to the exact half-up value); every other
// cent-quantized case in the grid is unchanged. In general it moves
// ordinaryTax by 1¢ only at exact half-cent ties, and never elsewhere.
function bracketWalkCents(
  taxableOrdinary: number,
  law: YearLaw,
  fs: FilingStatus,
): { ordinaryTaxCents: number; layers: BracketLayer[] } {
  const ordinaryTiCents = Math.round(taxableOrdinary * 100);
  const tops = law.brackets[fs];
  const layers: BracketLayer[] = [];
  let prevCents = 0;
  let ordinaryTaxCents = 0;
  for (let i = 0; i < tops.length; i++) {
    const top = tops[i] ?? Infinity;
    const topCents = Number.isFinite(top) ? top * 100 : Infinity;
    if (ordinaryTiCents <= prevCents) break;
    const amountCents = Math.min(ordinaryTiCents, topCents) - prevCents;
    const ratePct = law.rates[i] ?? 0;
    const taxCents = Math.floor((amountCents * ratePct + 50) / 100);
    layers.push({
      ratePct,
      from: prevCents / 100,
      to: Number.isFinite(top) ? top : null,
      amount: amountCents / 100,
      tax: taxCents / 100,
    });
    ordinaryTaxCents += taxCents;
    prevCents = topCents;
  }
  return { ordinaryTaxCents, layers };
}

// Cent-quantization test for the bracket walk (C2-S2): the
// integer-cents walk is exact only where its inputs are exact
// cents — whole-dollar bracket tops and a cent-quantized taxable
// amount. Whole-dollar tops hold on the published rows and on
// the carried-forward rows (2027+ price under the 2026 row).
// A fractional-cent taxable amount fails it — the
// senior-deduction phase-out and §68 dust can produce one —
// and rounding such an amount to cents first would itself move
// the tax by up to 1¢ in a share of years, a behavior change
// the fix does not ask for. The float walk is retained there.
// An exact tie on a fractional input is possible in principle:
// it needs phase-out dust aligned to a lattice point, and one is
// constructible (2026 MFJ, taxable income $800,000.2297297…,
// 37% layer $11,581.085, priced $11,581.08, layers 1¢ under the
// total) — but none occurs in the priced grids, and the retained
// float walk prices such a tie 1¢ low, as before. Extending the
// integer walk to fractional inputs would need exact-decimal
// taxable income, which the float pricer does not carry.
function bracketInputsAreCentQuantized(
  taxableOrdinary: number,
  law: YearLaw,
  fs: FilingStatus,
): boolean {
  if (Math.abs(taxableOrdinary * 100 - Math.round(taxableOrdinary * 100)) > 1e-6) return false;
  for (const top of law.brackets[fs]) {
    if (Number.isFinite(top) && Math.abs(top - Math.round(top)) > 1e-9) return false;
  }
  return true;
}

// Preferential-staircase tax in exact integer cents (C2 round 2):
// the 0% / 15% / 20% staircase has the same exact-tie defect
// C2-S2 fixes in the ordinary walk — the float product rounds an
// exact half-cent 15% layer 1¢ low (2026 MFJ, at15 $100.30: exact
// $15.045, float 0.15 * 100.30 = 15.044999999999998, priced $15.04).
// Only the 15% layer can tie on cent inputs (15c ≡ 50 (mod 100)
// needs c ≡ 10 (mod 20)); the 20% layer cannot tie (20c ≡ 50
// (mod 100) has no solution — LHS even, RHS odd) and the 0% layer
// is $0. Do NOT round per layer: the 20% layer is not cent-integral
// (20% of 1¢ is 0.2¢), so the total is computed exactly once —
// Math.floor((15 * at15Cents + 20 * at20Cents + 50) / 100) — on
// cent-quantized inputs, and the float sum is kept bit-identically
// otherwise. Returns null when either amount is not
// cent-quantized (same 1e-6-cent gate as bracketInputsAreCentQuantized).
function ltcgStaircaseTaxCents(at15: number, at20: number): number | null {
  const at15Cents = at15 * 100;
  const at20Cents = at20 * 100;
  if (Math.abs(at15Cents - Math.round(at15Cents)) > 1e-6) return null;
  if (Math.abs(at20Cents - Math.round(at20Cents)) > 1e-6) return null;
  return Math.floor(
    (15 * Math.round(at15Cents) + 20 * Math.round(at20Cents) + 50) / 100,
  );
}

function bracketTax(taxableOrdinary: number, law: YearLaw, fs: FilingStatus): number {
  const tops = law.brackets[fs];
  let tax = 0;
  let prev = 0;
  for (let i = 0; i < tops.length; i++) {
    const top = tops[i] ?? Infinity;
    const rate = (law.rates[i] ?? 0) / 100;
    if (taxableOrdinary <= prev) break;
    tax += (Math.min(taxableOrdinary, top) - prev) * rate;
    prev = top;
  }
  return tax;
}

// Ordinary-bracket tax and display layers, one call (C2-S2).
// Cent-quantized inputs take the integer-cents walk, so the layers
// sum exactly to ordinaryTax by construction; fractional inputs
// keep the float walk, bit-identical to before.
function ordinaryBracket(
  taxableOrdinary: number,
  law: YearLaw,
  fs: FilingStatus,
): { ordinaryTax: number; layers: BracketLayer[] } {
  if (bracketInputsAreCentQuantized(taxableOrdinary, law, fs)) {
    const { ordinaryTaxCents, layers } = bracketWalkCents(taxableOrdinary, law, fs);
    return { ordinaryTax: ordinaryTaxCents / 100, layers };
  }
  const ordinaryTax = bracketTax(taxableOrdinary, law, fs);
  const layers: BracketLayer[] = [];
  {
    let prev = 0;
    for (let i = 0; i < law.brackets[fs].length; i++) {
      const top = law.brackets[fs][i] ?? Infinity;
      if (taxableOrdinary <= prev) break;
      const amount = Math.min(taxableOrdinary, top) - prev;
      const ratePct = law.rates[i] ?? 0;
      layers.push({
        ratePct,
        from: r2(prev),
        to: Number.isFinite(top) ? top : null,
        amount: r2(amount),
        tax: r2(amount * (ratePct / 100)),
      });
      prev = top;
    }
  }
  return { ordinaryTax, layers };
}

function marginalRate(taxableOrdinary: number, law: YearLaw, fs: FilingStatus): number {
  const tops = law.brackets[fs];
  for (let i = 0; i < tops.length; i++) {
    if (taxableOrdinary < (tops[i] ?? Infinity)) return law.rates[i] ?? 0;
  }
  return law.rates[law.rates.length - 1] ?? 37;
}

// THE UNINDEXED-THRESHOLD DEFLATION RULE (explicit mechanism,
// T1): the law figures a statute does NOT inflation-index —
// the §86 Social Security provisional-income thresholds, the
// §1411 NIIT thresholds, and the OBBBA §151(d)(5)(C) senior-deduction
// amount and phase-out start — are stated in the dollars of
// the law row a year prices under. In today's-dollars pricing
// those nominal figures buy less each year, so the engine
// deflates them at the plan's inflation input by the number of
// years the priced year runs PAST ITS OWN ROW's year: 1.0 for
// a year pricing under its own published row, and one more
// deflation step for each carried-forward year beyond the
// newest row. (Anchoring at the row's year rather than at the
// newest row is the same number wherever the two could differ
// today — a year with its own row deflates 0 years under
// either anchor, and a carried-forward year's row IS the
// newest row — and it keeps the rule correct when a newer row
// is added: the new row's unindexed figures start undeflated
// in its own year.)
export function deflationFactor(
  calendarYear: number,
  lawYear: number,
  inflationPct: number,
): number {
  const years = Math.max(0, calendarYear - lawYear);
  const factor = 1 / Math.pow(1 + inflationPct / 100, years);
  // Defense in depth (build v66, boundary audit F2): the
  // writers refuse inflationPct ≤ −100 in the shared schema,
  // but a non-finite factor must never reach a priced amount
  // from ANY caller — at −100% the divisor is 0 and the
  // factor is Infinity, which would price statute-fixed
  // amounts (the senior deduction, thresholds) at Infinity
  // instead of refusing.
  if (!Number.isFinite(factor)) {
    throw new Error(
      `deflationFactor: non-finite factor for inflationPct ${inflationPct} over ${years} year(s) — inflation must be greater than −100%.`,
    );
  }
  return factor;
}

// The MAGI ceiling of IRMAA tier `tierIndex` under a law row,
// in today's dollars. Only the second-to-last tier's ceiling
// (the top tier's floor, $500k single / $750k joint) is adjusted:
// it is fixed by statute through 2028, then indexed, so in
// today's dollars it deflates only for the steps through 2028
// counted from the row's own year (under the 2026 row: the
// 2027 and 2028 steps; under carry-forward the deflated floor
// then stays put in real terms, as an indexed figure does).
// Tiers 0–3 are indexed figures and stay at their raw values.
// This is the single source for that deflated floor — both
// irmaaTierFor and the "just over the line" pill measure
// against it, so they can never disagree about where Tier 5
// starts.
export function irmaaTierUpTo(
  tierIndex: number,
  filingStatus: FilingStatus,
  law: YearLaw,
  calendarYear: number,
  inflationPct: number,
): number {
  const tier = law.irmaaTiers[tierIndex];
  if (!tier) return Infinity;
  let upTo = filingStatus === "mfj" ? tier.upToMfj : tier.upToSingle;
  if (tierIndex === law.irmaaTiers.length - 2 && Number.isFinite(upTo)) {
    const deflYears = Math.min(
      Math.max(0, calendarYear - law.year),
      Math.max(0, 2028 - law.year),
    );
    upTo = upTo / Math.pow(1 + inflationPct / 100, deflYears);
  }
  return upTo;
}

// IRMAA tier index (0 = no surcharge … 5 = top tier) for a MAGI,
// under a law row's tiers. HOH uses the single thresholds.
export function irmaaTierFor(
  magi: number,
  filingStatus: FilingStatus,
  law: YearLaw,
  calendarYear: number,
  inflationPct: number,
): number {
  const tiers = law.irmaaTiers;
  for (let i = 0; i < tiers.length; i++) {
    const upTo = irmaaTierUpTo(i, filingStatus, law, calendarYear, inflationPct);
    if (i === tiers.length - 2 && Number.isFinite(upTo)) {
      // The second-highest tier's stored top is the whole
      // dollar BELOW the top tier's statutory floor ($499,999
      // under the $500,000 single floor; $749,999 under
      // $750,000 joint): the top tier starts AT the floor, so
      // this tier runs up to — but not including — the floor
      // itself. Where the stored top is the operative boundary
      // (no deflation step applied — upTo IS the stored top),
      // compare against the floor (stored top + $1) with a
      // strict less-than, so a fractional MAGI strictly between
      // the stored top and the floor — $499,999.50 single,
      // $749,999.50 joint — lands in THIS tier, while exactly
      // $500,000 / $750,000 lands in the top tier. (Round-7 fix
      // 3.1: the plain `magi <= upTo` comparison sent that
      // fractional MAGI to the top tier.) Integer MAGIs
      // classify exactly as before at every tier.
      // In DEFLATED years (the 2027–2028 steps) the boundary
      // stays the deflated stored top from irmaaTierUpTo: the
      // tier cap, the "just over the line" pill, and this
      // classifier deliberately share that ONE deflated line
      // (the R7-5 alignment), and splitting the classifier off
      // it by a fraction of a deflated dollar would move the
      // settled tier-cap fills that alignment pinned.
      const tier = tiers[i];
      const rawUpTo = tier
        ? filingStatus === "mfj"
          ? tier.upToMfj
          : tier.upToSingle
        : upTo;
      if (upTo === rawUpTo) {
        if (magi < rawUpTo + 1) return i;
        continue;
      }
      if (magi <= upTo) return i;
      continue;
    }
    if (magi <= upTo) return i;
  }
  return tiers.length - 1;
}

// Annual IRMAA surcharge (Part B surcharge + Part D surcharge)
// for one person at a tier, under a law row.
export function irmaaAnnualPerPerson(tier: number, law: YearLaw): number {
  const t = law.irmaaTiers[tier] ?? law.irmaaTiers[0];
  if (!t) return 0;
  return r2(((t.partBTotalMonthly - law.partBStandardMonthly) + t.partDSurchargeMonthly) * 12);
}

/* ---------------- Washington capital-gains excise (RCW 82.87) ----------------
   The T3 state layer. Washington capital gains (RCW
   82.87.020(16)) are the individual's adjusted long-term
   capital gain as modified by the deductions of RCW 82.87.060:
   the standard deduction and the charitable donation
   deduction (the qualified family-owned small business
   deduction of RCW 82.87.070 has no engine input and is not
   priced). The excise is 7% of Washington capital gains
   (RCW 82.87.040(1)(a)) plus, from January 1, 2025, 2.9% of
   the portion exceeding $1,000,000 (RCW 82.87.040(1)(b)) —
   the DOR's tiered statement of the same law: the first
   $1,000,000 of TAXABLE Washington capital gains at 7%, the
   excess at 9.9%. Every parameter comes from the priced
   year's law row (the T1 mechanism). The $1,000,000 surtax
   threshold is statute-fixed: RCW 82.87.040(1)(b) states it
   and it is NOT among the amounts RCW 82.87.150 adjusts
   annually, so — like the statute-fixed federal thresholds
   — it DEFLATES in today's-dollars projections by the
   priced year's deflation factor (build v61, F1): the
   caller passes that factor in and only the threshold is
   scaled by it. The standard deduction and the charitable
   threshold / cap ARE among RCW 82.87.150's indexed amounts
   (DOR publishes their adjusted values), so they stay at
   their law-row nominal values, undeflated. A year whose
   gains are negative owes $0 and carries nothing forward
   (RCW 82.87.040(3)): the base here is floored at $0 before
   any deduction. That no-carryforward rule is about the
   negative Washington amount itself: the federal ledger's
   Washington-attributable carryforward (build v101) is
   netted by the CALLER into the base it passes here (see
   the waGainsBase input), never inside this pricer. */

export type WaCapitalGainsResult = {
  // WA-allocated long-term gains entering the base (≥ 0).
  waGains: number;
  standardDeduction: number;
  charitableDeduction: number;
  // Washington capital gains after deductions (≥ 0) — the
  // amount the tiered rate prices.
  taxableGains: number;
  tax: number;
};

export function waCapitalGainsTax(args: {
  // The year's net long-term capital gain or loss from
  // capital transactions (the engine's `ltcg`): realized
  // gains from taxable-account sales. NOT the gains stack —
  // qualified dividends are not capital gains.
  ltcg: number;
  charitableDonations?: number;
  law: YearLaw;
  // The priced year's deflation factor (deflationFactor of
  // the calendar year against the law row's year at the
  // plan's inflation rate), applied ONLY to the statute-fixed
  // $1,000,000 surtax threshold — see the block comment above.
  // Omitted = 1 (a year pricing under its own law row, and
  // every direct fixture call, deflates zero steps).
  deflationFactor?: number;
}): WaCapitalGainsResult {
  const waGains = Math.max(0, args.ltcg);
  const donations = Math.max(0, args.charitableDonations ?? 0);
  const charitableDeduction = Math.min(
    args.law.waCharitableCap,
    Math.max(0, donations - args.law.waCharitableThreshold),
  );
  const taxableGains = Math.max(
    0,
    waGains - args.law.waStandardDeduction - charitableDeduction,
  );
  const surtaxThreshold =
    args.law.waAdditionalThreshold * (args.deflationFactor ?? 1);
  const atBase = Math.min(taxableGains, surtaxThreshold);
  const above = taxableGains - atBase;
  const tax =
    (args.law.waRatePct / 100) * atBase +
    ((args.law.waRatePct + args.law.waAdditionalRatePct) / 100) * above;
  return {
    waGains: r2(waGains),
    standardDeduction: r2(args.law.waStandardDeduction),
    charitableDeduction: r2(charitableDeduction),
    taxableGains: r2(taxableGains),
    tax: r2(tax),
  };
}

/* ---------------- Capital-loss carryforward ledger (§§1211(b) / 1212) ----------------
   The ledger lives in ./lossLedger (Engine Review C1): the
   transform, its cap, and its types moved there verbatim; this
   module re-exports them so every existing import site keeps
   working unchanged. The import above keeps this module's own
   call sites (the march's ledger wiring) resolving. */
export { applyLossLedger, capitalLossAllowanceCap } from "./lossLedger";
export type { LossCarryforward, LossLedgerYearResult } from "./lossLedger";

/* ---------------- Education credits (IRC §25A) ----------------
   The T6 build. One transform prices the year's education
   credits from the year's entered students — the single
   place the §25A rules live, shared by every pricing
   surface through priceYear:

   · The American Opportunity Tax Credit prices PER
     STUDENT the household marks AOTC-eligible: 100% of
     the first tier-1 expenses plus the tier-2 rate on the
     next tier-2 expenses (the year's law row; at the
     statutory rates the maximum is $2,500 per student).
   · The Lifetime Learning Credit prices PER RETURN: its
     rate on up to the row's expense cap of the expenses
     of the students NOT claimed for the AOTC. The same
     student's expenses never support both credits
     (§25A coordination — a student is claimed for one
     credit or the other, never both).
   · The CHOICE is priced both statutory ways — (a) AOTC
     for every eligible student + LLC over the remaining
     students' expenses, and (b) no AOTC at all, LLC over
     every student's expenses — and the allocation with
     the larger total benefit (refundable portion plus
     the nonrefundable portion the year's tax can absorb)
     wins; the year output names the choice. (Under the
     shared phase-out, allocation (a) weakly dominates
     (b) whenever an eligible student has expenses — the
     AOTC prices each of its capped dollars at or above
     the LLC's rate — but both are computed, so the
     better-of is the engine's priced result, not an
     assumption, and stays correct if a future law row
     ever separates the two credits' terms.)
   · Both credits phase out ratably over the year's
     §25A(d) range on modified AGI — AGI here: the
     statute adds back only the §§911 / 931 / 933
     foreign-income exclusions, which the engine does
     not model (tax-exempt interest is NOT added back).
   · The refundable portion is the row's refundable
     share (40%) of the AOTC after its phase-out
     (§25A(i)) — payable regardless of the year's
     liability, reported separately, and never netted
     into the year's tax by this function.
   · The nonrefundable portion (the AOTC remainder plus
     the LLC) is applied against the year's income tax —
     ordinary + capital-gains tax — capped there, so it
     can never take the federal tax below the year's
     NIIT: the Form 1040 ordering (nonrefundable credits
     reduce the line-16 tax; the NIIT arrives afterward
     as an other tax).
   · Every §25A dollar figure is statutory and
     unindexed, so — like the NIIT thresholds and the
     SALT cap — the expense caps and the phase-out range
     deflate by the year's `defl` into today's dollars;
     in a law row's own year defl is 1 and the published
     figures apply exactly.
   Form 8863 rounds the phase-out ratio to three decimals;
   the engine uses the exact ratio, its standing treatment
   of statutory ratios (the §86 and §151(d)(5)(C) phase-outs price
   the same way). */

export type EducationCreditsResult = {
  // The winning allocation's tentative AOTC after its
  // phase-out (summed over the eligible students claimed
  // for it); $0 when the LLC-only allocation wins or no
  // credit prices.
  aotc: number;
  // The winning allocation's tentative LLC after its
  // phase-out.
  llc: number;
  // Which allocation the year took: "aotc" when the
  // winning allocation claims the AOTC, "llc" when it
  // claims only the Lifetime Learning Credit, "none"
  // when no credit prices.
  choice: "aotc" | "llc" | "none";
  // The nonrefundable portion APPLIED against the year's
  // income tax: the winning allocation's tentative
  // nonrefundable credit (the AOTC remainder plus the
  // LLC) capped at the year's income tax before credits.
  nonrefundableApplied: number;
  // The refundable AOTC portion (the row's refundable
  // share of the winning allocation's AOTC after its
  // phase-out): payable in full regardless of the year's
  // liability, reported separately — never netted into
  // the year's tax here.
  refundable: number;
};

export function educationCreditsFor(args: {
  students: EducationStudent[] | null | undefined;
  filingStatus: FilingStatus;
  // The year's AGI — the §25A(d) phase-out runs on
  // modified AGI, which adds back only foreign-income
  // exclusions the engine does not model.
  agi: number;
  // The year's income tax before credits (ordinary +
  // capital-gains tax; the NIIT is not offsettable by
  // nonrefundable credits — the Form 1040 ordering).
  taxBeforeCredits: number;
  law: YearLaw;
  // The year's deflation factor for statutory dollar
  // figures (deflationFactor of the priced year against
  // its law row).
  defl: number;
}): EducationCreditsResult {
  const none: EducationCreditsResult = {
    aotc: 0,
    llc: 0,
    choice: "none",
    nonrefundableApplied: 0,
    refundable: 0,
  };
  const students = (args.students ?? []).filter(
    (s) => s != null && Number.isFinite(s.expenses) && s.expenses > 0,
  );
  if (students.length === 0) return none;
  const law = args.law;
  const defl = args.defl;
  const tier1Cap = law.aotcTier1Expenses * defl;
  const tier2Cap = law.aotcTier2Expenses * defl;
  const llcCap = law.llcExpenseCap * defl;
  // The §25A(d) phase-out fraction for the year: the
  // share of the credit lost to the MAGI range.
  const phaseStart = law.eduPhaseOutStart[args.filingStatus] * defl;
  const phaseWidth = law.eduPhaseOutWidth[args.filingStatus] * defl;
  const excess = Math.max(0, args.agi - phaseStart);
  const phasedOut =
    phaseWidth > 0 ? Math.min(1, excess / phaseWidth) : excess > 0 ? 1 : 0;
  const keep = 1 - phasedOut;
  if (keep <= 0) return none;
  const aotcForStudent = (expenses: number): number => {
    const e = Math.max(0, expenses);
    const tier1 = Math.min(e, tier1Cap);
    const tier2 = Math.min(Math.max(0, e - tier1Cap), tier2Cap);
    return (
      (law.aotcTier1RatePct / 100) * tier1 +
      (law.aotcTier2RatePct / 100) * tier2
    );
  };
  const llcForExpenses = (expenses: number): number =>
    (law.llcRatePct / 100) * Math.min(Math.max(0, expenses), llcCap);
  const liability = Math.max(0, args.taxBeforeCredits);
  // One allocation priced end to end: its tentative
  // credits after the phase-out, split refundable /
  // nonrefundable, and its total benefit against the
  // year's liability — the figure the better-of compares.
  const price = (aotcTentative: number, llcTentative: number) => {
    const aotc = aotcTentative * keep;
    const llc = llcTentative * keep;
    const refundable = (law.aotcRefundablePct / 100) * aotc;
    const nonrefundableTentative = aotc - refundable + llc;
    const nonrefundableApplied = Math.min(nonrefundableTentative, liability);
    return {
      aotc,
      llc,
      refundable,
      nonrefundableApplied,
      benefit: refundable + nonrefundableApplied,
    };
  };
  const eligible = students.filter((s) => s.aotcEligible);
  const others = students.filter((s) => !s.aotcEligible);
  const sum = (list: EducationStudent[]): number =>
    list.reduce((a, s) => a + Math.max(0, s.expenses), 0);
  // Allocation (a): AOTC for every eligible student; the
  // LLC pool is the OTHER students' expenses only — an
  // AOTC student's expenses never enter it (coordination).
  const allocA = price(
    eligible.reduce((a, s) => a + aotcForStudent(s.expenses), 0),
    llcForExpenses(sum(others)),
  );
  // Allocation (b): no AOTC; every student's expenses
  // share the one per-return LLC cap.
  const allocB = price(0, llcForExpenses(sum(students)));
  const winner = allocB.benefit > allocA.benefit ? allocB : allocA;
  if (winner.benefit <= 0) return none;
  return {
    aotc: r2(winner.aotc),
    llc: r2(winner.llc),
    choice: winner.aotc > 0 ? "aotc" : "llc",
    nonrefundableApplied: r2(winner.nonrefundableApplied),
    refundable: r2(winner.refundable),
  };
}

/* ---------------- Alternative minimum tax (IRC §55) ----------------
   The T7 build, CORE SCOPE (Decision Point 8 of the
   tax-engine expansion spec). One transform prices the
   year's parallel tentative minimum tax from the year's
   regular-tax result — the single place the §55 rules
   live, shared by every pricing surface through priceYear:

   · AMTI starts from the year's regular TAXABLE INCOME
     (Form 6251 line 1 starts from the Form 1040 taxable
     income, floored at $0 as the 1040 floors it) and adds
     back the adjustments this engine has the quantities
     for: the state-and-local-tax deduction ACTUALLY
     TAKEN — the year's itemized SALT after the
     §164(b)(7) cap (§56(b)(1)) — in a year the itemized
     side won, and the STANDARD DEDUCTION (base + age-65+
     add-ons, §56(b)(1)) in a year the standard side won.
     The OBBBA §151(d)(5)(C) senior deduction is added back in
     BOTH branches: the 2025 Form 6251 instructions place
     the add-back in §56(b)(5)(D), the standard-deduction
     disallowance family — §151(d)(5)(C) is claimable whether or
     not the filer itemizes and is disallowed for AMT
     either way, so the year's priced §151(d)(5)(C) amount joins
     whichever add-back applies. (An earlier build read
     §56(b)(1) alone and did not add it back; the
     instructions' §56(b)(5)(D) placement governs.)
     Mortgage interest and charitable contributions are
     not adjustments either (acquisition-debt interest
     and charitable gifts are deductible under both
     systems), so they never enter AMTI beyond their
     place inside taxable income.
   · The §55(d) exemption — the year's law row by filing
     status — is reduced by the row's phase-out rate for
     each dollar of AMTI above the row's phase-out start
     (25% through 2025; 50% from 2026 under OBBBA §70107),
     never below $0. The taxable excess is AMTI minus the
     surviving exemption.
   · The tentative minimum tax prices the excess under
     §55(b)(3)'s structure: the NON-preferential part at
     the row's 26% rate up to the row's breakpoint and
     28% above it, and the preferential part — the
     long-term gains and qualified dividends inside the
     year's taxable income, capped at the excess — under
     the capital-gain worksheet treatment: the same 0% /
     15% / 20% staircase as the regular tax, stacked on
     the year's REGULAR-TAX ordinary stack against the
     year's own LTCG thresholds — Form 6251 Part III
     (lines 20 / 27) imports the stack amounts from the
     regular-tax Qualified Dividends and Capital Gain
     Tax Worksheet, so the thresholds are consumed by
     the regular ordinary taxable income (taxable income
     minus the gains inside it), NOT by the ordinary
     portion of the AMT excess; the AMT excess still
     controls the total amount subject to tentative tax.
     Preferential rates are
     preserved, as the statute requires — a gains-heavy
     year is not re-taxed at 26% / 28%. (With preferential
     rates at or below 20% < 26%, this sum never exceeds
     the flat 26% / 28% tax on the whole excess, so the
     worksheet's smaller-of cap can never bind and is not
     separately computed.)
   · AMT owed = max(0, tentative minimum tax − regular
     tax), where the regular tax is the year's income tax
     (ordinary + capital-gains) after nonrefundable
     credits — the Form 6251 line-11 side of the
     comparison. The NIIT is NOT part of that comparison
     (it is a separate chapter tax, never on Form 6251);
     it is added to the year's federal tax after, beside
     the AMT.
   · Every §55 figure is inflation-indexed and published
     per year, so — like the brackets and the standard
     deduction — the row's figures apply as published
     with NO today's-dollars deflation under
     carry-forward.
   · NAMED LIMITATIONS (out of core scope — the engine
     has no inputs for these §56 / §57 items and invents
     none): the incentive-stock-option bargain element
     (§56(b)(3)), tax-exempt interest from private-
     activity bonds (§57(a)(5)), depreciation differences
     (§56(a)(1) / (g)), passive-activity and other §56(a)
     recomputations, the AMT foreign tax credit, and the
     §53 credit for prior-year minimum tax. A household
     with those items can owe more AMT than this engine
     prices; the contract publishes exactly this list. */

export type AmtResult = {
  // Alternative minimum taxable income: regular taxable
  // income plus the core-scope add-backs.
  amti: number;
  // The §55(d) exemption after its phase-out (the amount
  // subtracted from AMTI to reach the taxable excess).
  exemption: number;
  // Tentative minimum tax (§55(b)): the 26% / 28% tax on
  // the taxable excess with preferential rates preserved
  // on the gains stack.
  tentativeTax: number;
  // AMT owed: the excess of the tentative tax over the
  // year's regular income tax, never below $0.
  owed: number;
};

export function amtFor(args: {
  // The year's regular taxable income (already floored
  // at $0, as priceYear computes it).
  taxableIncome: number;
  // Which deduction side the year took (priceYear's
  // greater-of result) — decides which add-back applies.
  deductionTaken: "standard" | "itemized";
  // The standard deduction (base + age-65+ add-ons) —
  // the add-back in a standard-deduction year. The §151(d)(5)(C)
  // senior deduction is never part of this figure; it
  // arrives separately (seniorDeduction below) and is
  // added back in BOTH branches.
  standardDeduction: number;
  // The SALT amount actually deducted (after the
  // §164(b)(7) cap) — the add-back in an itemized year.
  itemizedSaltAllowed: number;
  // The year's priced §151(d)(5)(C) senior deduction amount —
  // added back in both branches (§56(b)(5)(D): §151(d)(5)(C) is
  // claimable whether or not the filer itemizes and is
  // disallowed for AMT either way).
  seniorDeduction: number;
  // The preferential dollars (long-term gains + qualified
  // dividends) inside the year's regular taxable income —
  // the part of the taxable excess the capital-gain
  // worksheet treatment prices at 0% / 15% / 20%.
  gainsInTaxableIncome: number;
  // The year's regular-tax ordinary stack: regular
  // taxable income minus the preferential dollars inside
  // it (priceYear's ordinaryTi). Form 6251 Part III
  // (lines 20 / 27) imports the capital-gain stack
  // amounts from the regular-tax Qualified Dividends and
  // Capital Gain Tax Worksheet, so the 0% / 15% / 20%
  // thresholds stack on THIS figure — not on the
  // ordinary portion of the AMT taxable excess.
  ordinaryStack: number;
  // The year's regular income tax for the §55 comparison:
  // ordinary + capital-gains tax after nonrefundable
  // credits, BEFORE the NIIT (Form 6251's line-11 side).
  regularTax: number;
  filingStatus: FilingStatus;
  law: YearLaw;
}): AmtResult {
  const law = args.law;
  const fs = args.filingStatus;
  const addback =
    (args.deductionTaken === "standard"
      ? Math.max(0, args.standardDeduction)
      : Math.max(0, args.itemizedSaltAllowed)) +
    Math.max(0, args.seniorDeduction);
  const amti = Math.max(0, args.taxableIncome) + addback;
  const phaseOutExcess = Math.max(0, amti - law.amtPhaseOutStart[fs]);
  const exemption = Math.max(
    0,
    law.amtExemption[fs] - (law.amtPhaseOutRatePct / 100) * phaseOutExcess,
  );
  const excess = Math.max(0, amti - exemption);
  const pref = Math.min(excess, Math.max(0, args.gainsInTaxableIncome));
  const ordinaryExcess = excess - pref;
  // §55(b)(1) on the non-preferential part (§55(b)(3)(A)
  // reduces the amount taken into account there by the
  // capital-gain amount): the low rate up to the
  // breakpoint, the high rate above it.
  const atLow = Math.min(ordinaryExcess, law.amtBreakpoint);
  let tentative =
    (law.amtRateLowPct / 100) * atLow +
    (law.amtRateHighPct / 100) * (ordinaryExcess - atLow);
  // The capital-gain worksheet treatment on the
  // preferential part (Form 6251 Part III): the engine's
  // own regular-tax staircase (0% to the year's zero
  // top, 15% to the 20% floor, 20% above), stacked on
  // the REGULAR-TAX ordinary stack (args.ordinaryStack)
  // — Part III lines 20 / 27 import the stack amounts
  // from the regular-tax Qualified Dividends and Capital
  // Gain Tax Worksheet, so the thresholds are consumed by
  // the regular ordinary taxable income, NOT by the
  // ordinary portion of the AMT excess (ordinaryExcess).
  // The excess still caps the preferential amount priced
  // (pref above); only the threshold allocation follows
  // the regular stack.
  const zeroSpace = Math.max(0, law.ltcgZeroTop[fs] - args.ordinaryStack);
  const at0 = Math.min(pref, zeroSpace);
  const afterZero = pref - at0;
  const twentySpace = Math.max(
    0,
    law.ltcg20Floor[fs] - args.ordinaryStack - at0,
  );
  const at15 = Math.min(afterZero, twentySpace);
  const at20 = afterZero - at15;
  const staircaseCents = ltcgStaircaseTaxCents(at15, at20);
  tentative += staircaseCents != null ? staircaseCents / 100 : 0.15 * at15 + 0.2 * at20;
  const owed = Math.max(0, tentative - Math.max(0, args.regularTax));
  return {
    amti: r2(amti),
    exemption: r2(exemption),
    tentativeTax: r2(tentative),
    owed: r2(owed),
  };
}

export function priceYear(input: PriceYearInput): PriceYearResult {
  const law = lawForYear(input.calendarYear);
  const fs = input.filingStatus;
  const defl = deflationFactor(input.calendarYear, law.year, input.inflationPct);
  // Taxable yields (see PriceYearInput): dividends join the
  // gains stack; interest joins the ordinary side of AGI. With
  // both absent / 0 every sum below is the pre-yield sum, term
  // for term.
  const interestIncome = input.interestIncome ?? 0;
  const ordinaryDividends = input.ordinaryDividends ?? 0;
  const capitalLossAllowance = input.capitalLossAllowance ?? 0;
  // Capital netting (round-7 R7-1, defect 5.1; §§1222/1211(b)/
  // 1(h)): capital gains and losses net against EACH OTHER
  // only. `ltcg` is the year's net capital gain or loss from
  // capital transactions; a net capital LOSS does not reduce
  // qualified dividends — the dividends stay whole in the
  // preferential stack, and the loss reaches ordinary income
  // only through the §1211(b) allowance the caller passes
  // (capitalLossAllowance, subtracted in agiExclSs below).
  // Before this fix the raw sum netted a negative ltcg
  // against qualifiedDividends, erasing them from AGI, the
  // preferential stack, and the ACA MAGI alike.
  // qualifiedDividends is clamped the same way (C2 SHOULD-1):
  // a negative input must not drive the stack negative.
  const gainsStack = Math.max(0, input.ltcg) + Math.max(0, input.qualifiedDividends ?? 0);
  const agiExclSs =
    input.otherOrdinary + input.rmd + input.conversion + input.extraPreTaxDraw + gainsStack + interestIncome + ordinaryDividends - capitalLossAllowance;
  const provisional = agiExclSs + input.taxExemptInterest + 0.5 * input.ssBenefits;
  const ssTaxable = ssTaxableAmount(input.ssBenefits, provisional, fs, defl);
  // AGI is FINAL when struck here: the §170(p)
  // non-itemizer charitable deduction (2026 deduction
  // trio) is below the line — §63(b)(4) subtracts it from
  // AGI in determining taxable income, and §62 does not
  // list it — so it never reduces AGI, MAGI, or ACA MAGI.
  // Every AGI-driven step (the §151(d)(5)(C) phase-out, the SALT
  // phase-down, the charitable floor, the §68 threshold,
  // the education phase-outs, the ACA credit) prices on
  // these figures; the deduction step below applies
  // §170(p) inside `deductions` only.
  const agi = agiExclSs + ssTaxable;
  const magi = agi + input.taxExemptInterest;
  const acaMagi = magi + (input.ssBenefits - ssTaxable);

  const count65 =
    (input.agePrimary >= 65 ? 1 : 0) +
    (fs === "mfj" && input.ageSpouse != null && input.ageSpouse >= 65 ? 1 : 0);
  const standardDeduction =
    law.standardDeduction[fs] + law.age65Addon[fs] * count65;
  // The §151(d)(5)(C) senior deduction as a function of the AGI its
  // phase-out runs on: the deduction step below prices it
  // on the year's AGI — the same figure for both sides —
  // because §170(p) is below the line (§63(b)(4)) and never
  // reduces the AGI the §151(d)(5)(C) phase-out runs on.
  const seniorFor = (agiForPhaseOut: number): number => {
    if (
      input.calendarYear < SENIOR_DEDUCTION.firstYear ||
      input.calendarYear > SENIOR_DEDUCTION.lastYear ||
      count65 === 0
    ) {
      return 0;
    }
    // §151(d)(5)(C) MAGI adds back only foreign-income exclusions — NOT
    // tax-exempt interest — so the phase-out runs on AGI.
    // The §151(d)(5)(C) dollar figures are statutory (not indexed), so —
    // exactly like the §86 thresholds and the NIIT threshold
    // above — BOTH the per-person amount and the phase-out
    // start deflate into today's dollars by `defl` (1.0 in the
    // base law year and earlier, so 2025–2026 pricing is
    // unchanged). Deflating only one of the two would distort
    // the phase-out.
    const excess = Math.max(0, agiForPhaseOut - SENIOR_DEDUCTION.phaseOutStart[fs] * defl);
    const perPerson = Math.max(
      0,
      SENIOR_DEDUCTION.amountPerPerson * defl - SENIOR_DEDUCTION.phaseOutRate * excess,
    );
    return perPerson * count65;
  };
  let seniorDeduction = seniorFor(agi);
  // Itemized vs standard (T5; IRC §63): the year's deduction
  // is the GREATER of the standard side above (base + age-65+
  // add-ons — the add-ons belong to the standard deduction
  // only, §63(f), and never enter the itemized total) and the
  // household's itemized total, whose state-and-local-taxes
  // component is capped at the year's §164(b)(7) cap. The
  // cap is dated law the pricer consults BY CALENDAR YEAR
  // (Build B; SALT_SCHEDULE in taxLaw.ts): for every year,
  // the applicable limitation and phase-down threshold are
  // the schedule entry ENACTED for that year — $40,000 /
  // $500,000 in 2025, rising 1% a year through $41,624.16 /
  // $520,302.01 in 2029, then $10,000 with no phase-down
  // for taxable years beginning after 2029, permanently —
  // never the 2026 law row's figures carried forward.
  // (Years before 2025 price the schedule's pre-2025
  // entry: the $10,000 flat cap, no phase-down.) The
  // applied cap is the entry's cap
  // reduced by its phase-down rate × the modified AGI above
  // the entry's phase-down start, floored at the entry's
  // floor. §164(b)(7) modified AGI adds back only the
  // §§911 / 931 / 933 foreign-income exclusions (none
  // modeled) — tax-exempt interest is NOT added back — so
  // the phase-down runs on AGI, exactly as the §151(d)(5)(C)
  // phase-out above does. The cap's dollar figures are
  // statutory (not inflation-indexed), so — like the §86
  // thresholds, the NIIT threshold, and the senior-
  // deduction figures — they deflate into today's dollars
  // for each year the priced year runs past the schedule
  // entry it prices under; in an entry's own year the
  // factor is 1 and the enacted figures apply exactly
  // (for 2025 and 2026 that factor equals the old law-row
  // `defl`, so those years price bit-identically). The
  // OBBBA senior deduction is then added on top of
  // WHICHEVER side wins: §151(d)(5)(C) allows it whether or not the
  // filer itemizes (the law table's own note has always
  // stated this; until this build the engine modeled
  // standard-deduction filers only, so the distinction
  // never priced). With no itemized inputs the itemized
  // total is $0, the standard side wins, and every figure
  // is bit-identical to before this build.
  // SALT cap — every year prices through the dated schedule
  // (saltScheduleForYear): 2025–2029 on their own entries,
  // 2030+ on the post-2029 $10,000 entry, and pre-2025 years
  // on the pre-2025 $10,000 flat entry (dated 2024) — never
  // on the 2025 law row's $40,000 OBBBA cap. The 2025 and
  // 2026 entries replicate the law rows' SALT fields exactly,
  // so those years price bit-identically to the old law-row
  // path; the schedule path's deflation anchor is the entry
  // year, and for pre-2025 years the factor is 1.
  const saltEntered = Math.max(0, input.itemizedSaltPaid ?? 0);
  const salt = saltScheduleForYear(input.calendarYear);
  const saltDefl = deflationFactor(
    input.calendarYear,
    salt.entryYear,
    input.inflationPct,
  );
  const saltCapApplied = Math.max(
    salt.capFloor * saltDefl,
    salt.cap * saltDefl -
      (salt.phaseOutRatePct / 100) *
        Math.max(0, agi - salt.phaseOutStart * saltDefl),
  );
  const itemizedSaltAllowed = Math.min(saltEntered, saltCapApplied);
  /* ---- 2026 deduction trio (Pub. L. 119-21; DEDUCTION_2026
     in taxLaw.ts) — law years 2026 and later ONLY: a year
     priced under the 2025 law row (calendarYear 2025) takes
     none of the three and prices exactly as before this
     build. The three run in statutory order inside the
     deduction choice:
     1. The §170(b)(1)(I) charitable FLOOR for itemizers:
        the charitable component of the itemized total is
        the entered input reduced by 0.5% of the
        contribution base — the engine's AGI floored at $0
        (the engine models no NOL carryback).
        The floor applies to the engine's ONE aggregate
        charitable input. Floor-disallowed amounts do NOT
        carry forward (no state carries them).
     2. The §68 limitation, applied AFTER every other
        limitation (the SALT cap above, the floor, the
        mortgage rules — home mortgage interest is NOT
        exempt): the otherwise-allowable itemized total is
        reduced by 2/37 of the lesser of (a) that total or
        (b) the amount by which (taxable income determined
        without regard to §68, increased by the itemized
        total) exceeds the dollar threshold where the 37%
        bracket begins for this filing status and law year
        — the top of the year's 35% bracket in the law row.
        The REDUCED total is the itemized side of the
        greater-of comparison. The AMT step below keeps
        using the UNREDUCED figures (it is priced on the
        taxable income determined without regard to §68).
     3. The §170(p) non-itemizer charitable deduction: the
        standard side carries the standard deduction PLUS a
        deduction for the charitable input (treated as cash
        contributions — the engine's single input carries no
        cash/property split) capped per filing status. The
        floor NEVER applies to it. PLACEMENT: §170(p) sits in
        §63(b)(4) — a deduction FROM adjusted gross income in
        determining taxable income for a non-itemizer — and
        §62 does not list it, so it is BELOW THE LINE, never
        an AGI adjustment: when the standard side wins it is
        part of `deductions` (below), and AGI, MAGI, and ACA
        MAGI are NOT reduced by it. (The trio's original
        build priced it above the line as a flagged judgment
        call; the engine-audit round-2 fix corrected the
        placement to the statute.)
     The comparison therefore weighs TOTAL deduction
     effect: (standard + §170(p) + the §151(d)(5)(C) senior
     deduction, the senior deduction priced on the year's
     AGI) against (the §68-reduced itemized total + the
     same senior deduction). The senior deduction itself
     is never part of either side — §151(d)(5)(C) allows it on top
     of whichever side wins, exactly as before — it enters
     the comparison only so the greater-of choice weighs
     each side's full effect on taxable income. ---- */
  const deductionTrioApplies = input.calendarYear >= DEDUCTION_2026.firstYear;
  const charitableEntered = Math.max(0, input.itemizedCharitable ?? 0);
  // The contribution base (§170(b)(1)(H)) is AGI without regard to
  // any NOL carryback — the engine models none, so it is AGI —
  // floored at $0: a percentage limit on a negative base is $0,
  // never negative (C2-S1: at AGI −$10,000 the unguarded 60%
  // ceiling priced a −$6,000 "allowed" deduction, and the
  // unguarded 0.5% floor inflated the pre-ceiling amount).
  const contributionBase = Math.max(0, agi);
  const charitableFloor =
    deductionTrioApplies
      ? (DEDUCTION_2026.charitableFloorRatePct / 100) * contributionBase
      : 0;
  /* §170(b)(1)(G) percentage CEILING (engine-audit round-2
     Finding 4 fix): the charitable component of the itemized
     total may not exceed 60% of the contribution base (the
     year's AGI floored at $0). The engine's single aggregate input is
     treated as cash contributions to public charities (the
     documented simplification — no cash/property split), so
     the 60% cash ceiling applies to the whole input. The
     60% limit is in effect for every law year this engine
     holds, so — unlike the trio's floor — the ceiling is
     NOT gated on the 2026 law row. ORDERING: the floor is
     applied to the entered input first and the ceiling then
     caps the after-floor amount, so the final component
     never exceeds 60% of the contribution base. The base is floored at $0 above, so
     the component is never negative either (C2-S1). The excess over the ceiling
     does NOT carry forward: no §170(d)(1) carryforward
     ledger exists anywhere in the engine (floor-disallowed
     amounts likewise do not carry), so the cap errs
     conservative. The ceiling applies only here — the
     §170(p) candidate below keeps its own per-status caps
     and the Washington excise keeps pricing from the raw
     input. §68 still applies after this ceiling, exactly as
     after every other limitation. */
  const itemizedCharitableAllowed = Math.min(
    Math.max(0, charitableEntered - charitableFloor),
    (CHARITABLE_CEILING.ratePct / 100) * contributionBase,
  );
  const itemizedBefore68 =
    Math.max(0, input.itemizedMortgageInterest ?? 0) +
    itemizedSaltAllowed +
    itemizedCharitableAllowed +
    Math.max(0, input.itemizedOther ?? 0);
  const taxableWithout68 = Math.max(
    0,
    agi - itemizedBefore68 - seniorDeduction,
  );
  let section68Reduction = 0;
  if (deductionTrioApplies && itemizedBefore68 > 0) {
    const tops = law.brackets[fs];
    const threshold37 = tops[tops.length - 2] ?? Infinity;
    const excess68 = Math.max(
      0,
      taxableWithout68 + itemizedBefore68 - threshold37,
    );
    section68Reduction =
      (DEDUCTION_2026.section68Numerator /
        DEDUCTION_2026.section68Denominator) *
      Math.min(itemizedBefore68, excess68);
  }
  const itemizedDeduction = itemizedBefore68 - section68Reduction;
  // The §170(p) caps are statute-fixed ($1,000 / $2,000, not
  // indexed), so — exactly like the §151(d)(5)(C) senior
  // deduction above — the cap deflates into today's dollars
  // by `defl` at its use site (build v61, F4; 1.0 in the
  // base law year and earlier, so 2025–2026 pricing is
  // unchanged).
  const section170pCandidate = deductionTrioApplies
    ? Math.min(
        charitableEntered,
        DEDUCTION_2026.nonItemizerCharitableCap[fs] * defl,
      )
    : 0;
  // The §151(d)(5)(C) senior deduction is priced on the TRUE AGI on
  // both sides: §170(p) is below the line and never touches
  // the AGI its phase-out runs on.
  const standardEffect =
    standardDeduction + section170pCandidate + seniorDeduction;
  const itemizedEffect = itemizedDeduction + seniorDeduction;
  const deductionTaken: "standard" | "itemized" =
    itemizedEffect > standardEffect ? "itemized" : "standard";
  let nonItemizerCharitableDeduction = 0;
  let deductions: number;
  if (deductionTaken === "itemized") {
    deductions = itemizedDeduction + seniorDeduction;
  } else {
    // The standard side won: §170(p) applies BELOW the
    // line (§63(b)(4)) — AGI, MAGI, and ACA MAGI keep the
    // true figures struck above (the §86 taxable-benefits
    // amount is unaffected by §170(p) either way), and
    // `deductions` carries the standard deduction PLUS
    // the §170(p) amount PLUS the §151(d)(5)(C) senior deduction
    // (priced on the true AGI), so taxable income below
    // still foots as AGI − deductions.
    nonItemizerCharitableDeduction = section170pCandidate;
    deductions =
      standardDeduction + section170pCandidate + seniorDeduction;
  }
  const taxableIncome = Math.max(0, agi - deductions);

  const gainsInTi = Math.min(gainsStack, taxableIncome);
  const ordinaryTi = taxableIncome - gainsInTi;
  // Bracket stack: one call derives both ordinaryTax and the display
  // layers (C2-S2); see ordinaryBracket.
  const { ordinaryTax, layers: bracketLayers } = ordinaryBracket(ordinaryTi, law, fs);
  const zeroSpace = Math.max(0, law.ltcgZeroTop[fs] - ordinaryTi);
  const at0 = Math.min(gainsInTi, zeroSpace);
  const afterZero = gainsInTi - at0;
  const twentySpace = Math.max(0, law.ltcg20Floor[fs] - ordinaryTi - at0);
  const at15 = Math.min(afterZero, twentySpace);
  const at20 = afterZero - at15;
  const ltcgStaircaseCents = ltcgStaircaseTaxCents(at15, at20);
  const ltcgTax = ltcgStaircaseCents != null ? ltcgStaircaseCents / 100 : 0.15 * at15 + 0.2 * at20;
  // §1411 MAGI is AGI plus only the foreign-income exclusions
  // (not modeled here) — unlike the IRMAA MAGI above, it does
  // NOT add back tax-exempt interest, so the NIIT threshold is
  // tested against AGI, not `magi`. The NIIT base is net
  // investment income as §1411(c)(1)(A) defines it: gross
  // interest and dividends (qualified or not) plus net gain —
  // here, the gains stack (realized gains + qualified
  // dividends) plus interest income plus non-qualified
  // dividends. (Before this fix the base was the gains stack
  // only, which priced $0 of NIIT on interest-only income over
  // the threshold; the Part A independent verification, D5,
  // priced the statutory base at $1,900 on $300,000 of interest
  // at MAGI $300,000 MFJ, and the fix adopts the statute.)
  // Round-7 R7-2 (defect 5.2): an allowable net capital loss
  // reduces the §1411 base — net investment income is
  // interest + dividends (qualified or not) + NET gain, and a
  // net capital loss allowable for the year (the §1211(b)
  // allowance) nets against the other investment income,
  // floored at $0. The components here: interestIncome +
  // ordinaryDividends (non-qualified) + qualifiedDividends
  // (inside gainsStack) + the net capital result — the priced
  // gain when ltcg is positive, minus the allowable loss when
  // it is negative. gainsStack already carries the priced
  // gain + qualified dividends, so the base is gainsStack +
  // interest + non-qualified dividends − the allowance on a
  // loss year, floored at $0.
  const niitBase = Math.max(
    0,
    gainsStack +
      interestIncome +
      ordinaryDividends -
      (input.ltcg < 0 ? capitalLossAllowance : 0),
  );
  const niit =
    (law.niitRate / 100) *
    Math.min(niitBase, Math.max(0, agi - law.niitThreshold[fs] * defl));
  // Education credits (T6; IRC §25A): priced on the year's
  // entered students only — with none entered the result
  // is all $0 and the federal tax below is the pre-T6 sum
  // term for term. The nonrefundable portion applies
  // against the income tax (ordinary + capital-gains);
  // the refundable AOTC portion is reported on the result,
  // never netted in here.
  const education = educationCreditsFor({
    students: input.educationStudents,
    filingStatus: fs,
    agi,
    taxBeforeCredits: ordinaryTax + ltcgTax,
    law,
    defl,
  });
  const regularTaxAfterCredits = Math.max(
    0,
    ordinaryTax + ltcgTax - education.nonrefundableApplied,
  );
  // Alternative minimum tax (T7; IRC §55): the parallel
  // tentative minimum tax on the year's regular-tax
  // result (see amtFor). Priced on every year; with the
  // tentative tax at or below the regular tax the owed
  // amount is $0 and the federal tax below is the pre-T7
  // sum term for term — bit-identical for every year with
  // no AMT exposure.
  // The AMT tentative computation keeps using the
  // UNREDUCED figures (2026 deduction trio): in an
  // itemized year it is priced on the taxable income
  // determined WITHOUT regard to §68 (taxableWithout68
  // above) and the gains inside that figure, so the §68
  // reduction moves the regular tax only, never the
  // tentative minimum tax. In a standard year there is no
  // §68 figure and the priced taxable income is used as-is.
  // The §151(d)(5)(C) senior deduction amount is passed for the
  // §56(b)(5)(D) add-back inside amtFor, and the regular
  // ordinary stack (ordinaryTi — regular taxable income
  // minus the gains inside it) is passed because Form
  // 6251 Part III stacks the preferential staircase on
  // the regular-tax worksheet's stack, not on the AMT
  // excess's ordinary portion.
  const taxableForAmt =
    deductionTaken === "itemized" ? taxableWithout68 : taxableIncome;
  const amt = amtFor({
    taxableIncome: taxableForAmt,
    deductionTaken,
    standardDeduction,
    itemizedSaltAllowed,
    seniorDeduction,
    gainsInTaxableIncome: Math.min(gainsStack, taxableForAmt),
    ordinaryStack: ordinaryTi,
    regularTax: regularTaxAfterCredits,
    filingStatus: fs,
    law,
  });
  const federalTax = regularTaxAfterCredits + niit + amt.owed;
  // State tax (T3): a Washington-resident year prices the
  // capital-gains excise on the year's realized long-term
  // gains (input.ltcg — never the qualified dividends riding
  // the gains stack beside it) INSTEAD of the flat rate; any
  // other residence keeps the flat stateRatePct on federal
  // taxable income, bit-identical to before. The excise is
  // its own component of the year's tax, exactly where the
  // flat state tax stood: it feeds the settlement's tax bill,
  // the fill guardrail's step cost, and the score identity
  // through `stateTax` unchanged.
  const wa =
    input.residenceState === "WA"
      ? waCapitalGainsTax({
          // The excise base: the year's own realized gains
          // when the caller supplies them (T4 — the federal
          // loss ledger never nets against the excise), else
          // the priced `ltcg` itself, exactly as before.
          ltcg: input.waGainsBase ?? input.ltcg,
          // The ONE charitable input (T5): the same
          // itemizedCharitable figure that is a component of
          // the federal itemized total above is the
          // donations figure the RCW 82.87.080 deduction
          // prices from — no second charitable input exists.
          charitableDonations: input.itemizedCharitable,
          law,
          // The year's deflation factor, for the statute-fixed
          // surtax threshold only (build v61, F1) — the
          // DOR-indexed standard deduction and charitable
          // amounts inside the pricer stay nominal.
          deflationFactor: defl,
        })
      : null;
  const stateTax = wa ? wa.tax : (input.stateRatePct / 100) * taxableIncome;
  // EARLY-WITHDRAWAL PENALTY ON THE SPENDING DRAW (C9 fix 1 —
  // SHOULD 2): the §72(t) penalty on the pre-tax spending draw
  // (input.extraPreTaxDraw), priced with the march's draw-loop
  // semantics — per-owner own-age test, eligible-first shelter,
  // separation-age gate — on the per-owner split the caller
  // supplies. The conversion dial carries NO penalty here: a
  // conversion is a rollover, and its only penalty (tax
  // withheld from it) is the march's withholding path, which
  // this pricer never models; the RMD likewise carries none
  // (it prices at 73+, past 59½). The penalty is an additional
  // tax liability, computed beside the tax above and never
  // inside it. When the caller passes no eligibility facts
  // (the march's priceWith calls), a pre-59½ draw prices $0
  // with the flag set — the unknown, not a computed $0 — and
  // the march's own draw loop remains the penalty's home.
  // MUST-SUM CONTRACT (C9 fix 4 — SHOULD 1): the split must
  // sum to the draw. The attributed total is clamped to the
  // draw, primary-first (the march's sourcing order), so an
  // over-split never prices a penalty on money never drawn;
  // any unattributed remainder is treated as unanswered (the
  // flag, below), never silently priced at $0.
  const drawSplitSupplied =
    input.extraPreTaxDrawPrimary != null ||
    input.extraPreTaxDrawSpouse != null;
  const drawHeadroom = Math.max(0, input.extraPreTaxDraw);
  const drawP = drawSplitSupplied
    ? Math.min(Math.max(0, input.extraPreTaxDrawPrimary ?? 0), drawHeadroom)
    : 0;
  const drawS = drawSplitSupplied
    ? Math.min(
        Math.max(0, input.extraPreTaxDrawSpouse ?? 0),
        Math.max(0, drawHeadroom - drawP),
      )
    : 0;
  const shelterForDraw = (
    elig: number | null | undefined,
    sep: number | null | undefined,
    ownerAge: number,
  ): number => {
    if (elig == null) return 0;
    if (sep != null && (sep < 55 || ownerAge < sep)) return 0;
    return elig;
  };
  let earlyWithdrawalPenalty = 0;
  let earlyWithdrawalEligibilityUnknown = false;
  if (input.extraPreTaxDraw > 0) {
    if (!drawSplitSupplied) {
      // No attribution — the draw cannot be priced per owner.
      if (
        input.agePrimary < 59.5 ||
        (input.ageSpouse != null && input.ageSpouse < 59.5)
      ) {
        earlyWithdrawalEligibilityUnknown = true;
      }
    } else {
      if (drawP > 0 && input.agePrimary < 59.5) {
        if (input.pretax401kEligiblePrimary == null) {
          earlyWithdrawalEligibilityUnknown = true;
        } else {
          const ineligibleP = Math.max(
            0,
            drawP -
              shelterForDraw(
                input.pretax401kEligiblePrimary,
                input.separationAgePrimary,
                input.agePrimary,
              ),
          );
          if (ineligibleP > 0) {
            earlyWithdrawalPenalty = r2(
              earlyWithdrawalPenalty + r2(ineligibleP * 0.1),
            );
          }
        }
      }
      if (
        drawS > 0 &&
        input.ageSpouse != null &&
        input.ageSpouse < 59.5
      ) {
        if (input.pretax401kEligibleSpouse == null) {
          earlyWithdrawalEligibilityUnknown = true;
        } else {
          const ineligibleS = Math.max(
            0,
            drawS -
              shelterForDraw(
                input.pretax401kEligibleSpouse,
                input.separationAgeSpouse,
                input.ageSpouse,
              ),
          );
          if (ineligibleS > 0) {
            earlyWithdrawalPenalty = r2(
              earlyWithdrawalPenalty + r2(ineligibleS * 0.1),
            );
          }
        }
      }
      // MUST-SUM CONTRACT (C9 fix 4 — SHOULD 1): drawP + drawS
      // are clamped to the draw above, so any shortfall is an
      // unattributed remainder — dollars priced as income whose
      // owner (and therefore whose penalty) is unknown. Treat
      // it as unanswered, exactly as the no-split case does:
      // the flag is set when a pre-59½ owner exists, rather
      // than silently pricing $0 on it. A $0/$0 split on a
      // pre-59½ draw therefore collapses onto the no-split
      // case (flag true). The remainder itself prices no
      // penalty — the landing default is $0 + flag when the
      // penalty is unknown, never a guessed penalty.
      if (drawP + drawS < input.extraPreTaxDraw) {
        if (
          input.agePrimary < 59.5 ||
          (input.ageSpouse != null && input.ageSpouse < 59.5)
        ) {
          earlyWithdrawalEligibilityUnknown = true;
        }
      }
    }
  }
  // Provenance (Engine Review 3, E3-S1/E3-S2): pure metadata
  // naming the law row and the state-tax basis for this year
  // — no priced figure moves. The flat-rate note is the
  // estimate label: the rate is the caller's own figure,
  // and the result is never an exact state return.
  const lawProvenance = lawProvenanceForYear(input.calendarYear);
  const stateTaxProvenance: StateTaxProvenance = wa
    ? {
        kind: "wa-excise",
        residenceState: "WA",
        ratePct: null,
        note: "Washington capital-gains excise (RCW 82.87) on the year's Washington long-term gains, priced instead of the flat rate — the two never stack.",
      }
    : {
        kind: "flat-rate-estimate",
        residenceState: input.residenceState ?? null,
        ratePct: input.stateRatePct,
        note: `Estimate only: the caller-supplied ${input.stateRatePct}% rate applied to federal taxable income. Other states may differ in taxable-income definitions, deductions, credits, retirement-income exclusions, and marginal rates — this is not an exact state tax return.`,
      };
  return {
    provisionalIncome: r2(provisional),
    ssTaxable: r2(ssTaxable),
    agi: r2(agi),
    magi: r2(magi),
    acaMagi: r2(acaMagi),
    standardDeduction: r2(standardDeduction),
    seniorDeduction: r2(seniorDeduction),
    itemizedDeduction: r2(itemizedDeduction),
    itemizedSaltAllowed: r2(itemizedSaltAllowed),
    itemizedSaltCap: r2(saltCapApplied),
    itemizedCharitableAllowed: r2(itemizedCharitableAllowed),
    section68Reduction: r2(section68Reduction),
    nonItemizerCharitableDeduction: r2(nonItemizerCharitableDeduction),
    deductionTaken,
    deductions: r2(deductions),
    taxableIncome: r2(taxableIncome),
    taxableIncomeBeforeLossAllowance: r2(
      Math.max(0, agi - deductions + capitalLossAllowance),
    ),
    ordinaryTax: r2(ordinaryTax),
    ltcgTax: r2(ltcgTax),
    niit: r2(niit),
    federalTax: r2(federalTax),
    stateTax: r2(stateTax),
    earlyWithdrawalPenalty,
    earlyWithdrawalEligibilityUnknown,
    lawProvenance,
    stateTaxProvenance,
    waGains: wa ? wa.waGains : 0,
    waStandardDeduction: wa ? wa.standardDeduction : 0,
    waCharitableDeduction: wa ? wa.charitableDeduction : 0,
    waTaxableGains: wa ? wa.taxableGains : 0,
    educationAotc: education.aotc,
    educationLlc: education.llc,
    educationChoice: education.choice,
    educationNonrefundable: education.nonrefundableApplied,
    educationRefundable: education.refundable,
    amti: amt.amti,
    amtExemption: amt.exemption,
    amtTentativeTax: amt.tentativeTax,
    amtOwed: amt.owed,
    marginalBracketPct: marginalRate(ordinaryTi, law, fs),
    irmaaTier: irmaaTierFor(magi, fs, law, input.calendarYear, input.inflationPct),
    baseStandardDeduction: r2(law.standardDeduction[fs]),
    age65AddonTotal: r2(law.age65Addon[fs] * count65),
    count65,
    ordinaryTaxableIncome: r2(ordinaryTi),
    gainsInTaxableIncome: r2(gainsInTi),
    bracketLayers,
    gainsAt0: r2(at0),
    gainsAt15: r2(at15),
    gainsAt20: r2(at20),
  };
}

/* ---------------- ACA premium credit ---------------- */

export type AcaCreditResult = {
  credit: number;
  pctFpl: number;
  applicablePct: number;
  fpl: number;
  cliff: number; // 400% FPL for the household size
  overCliff: boolean;
  // ELIGIBILITY (Engine Review 6, E6-S2): below100Fpl is true
  // when household income is under 100% of the poverty line
  // for the household size — the standard §36B income test
  // then allows NO premium credit, and the $0 credit on this
  // result is that test's answer, not a priced $0 benefit.
  // eligibilityNote names the rule whenever below100Fpl is
  // true (null otherwise): for 2026+ coverage it states the
  // former §36B(c)(1)(B) exception was repealed by OBBBA
  // §71302, so no statutory exception is priced, and names
  // Treas. Reg. §1.36B-2(b)(6) as surviving that repeal but
  // NOT modeled; for 2025 coverage it states the pre-OBBBA
  // exception is NOT modeled, and (b)(6) is likewise NOT
  // modeled. Medicaid eligibility is never modeled and never
  // assumed — the engine prices the marketplace credit only.
  below100Fpl: boolean;
  // NICE-A (Engine Review 6 NICEs, E6 batch): under138Fpl is
  // true when household income is under 138% of the poverty
  // line — classified in integer cents (magiCents * 100 <
  // 138 * fplCents), never from the stored 2dp pctFpl, so 1¢
  // below 138% still reads true while the stored pctFpl
  // rounds up onto 138. The march flag and the Playground
  // Medicaid-routing flag both read this field.
  under138Fpl: boolean;
  eligibilityNote: string | null;
};

// The eligibility note for a below-100%-FPL credit result, by
// coverage year (Engine Review 6, E6-S2): the one wording
// every pricing path surfaces, so the march, the single-year
// pricer, and the December console can never disagree about
// why the credit is $0. For 2026+ the former
// §36B(c)(1)(B) exception — a lawfully present immigrant
// ineligible for Medicaid treated as at 100% FPL — was
// repealed by OBBBA §71302 (P.L. 119-21) for tax years
// beginning after December 31, 2025 (CMS guidance Dec 22,
// 2025; proposed regs REG-101576-26), so the standard test
// is the priced rule for those years — but Treas. Reg.
// §1.36B-2(b)(6) survives the repeal (a household the
// Exchange estimated at 100%–400% of the poverty line keeps
// a credit when actual income lands below 100%, provided
// advance payments were made) and is NOT modeled, because
// the engine never receives the Exchange's estimate. For
// 2025 the (c)(1)(B) exception existed and is NOT modeled,
// and (b)(6) is likewise NOT modeled: the result prices
// the standard test only, and a household that qualified
// under either exception would see a larger credit than this
// result shows.
export function acaBelow100Note(coverageYear: number): string {
  if (coverageYear >= 2026) {
    return "Below 100% of the poverty line: no premium credit under the standard §36B income test. The former §36B(c)(1)(B) exception for lawfully present immigrants ineligible for Medicaid was repealed by OBBBA §71302 for tax years after 2025, so no statutory exception is priced for this coverage year. Treas. Reg. §1.36B-2(b)(6) survives that repeal — a household the Exchange estimated at 100%–400% of the poverty line keeps a credit when actual income lands below 100%, provided advance payments were made — but it is not modeled here, because the engine never receives the Exchange's estimate. Medicaid eligibility is not modeled.";
  }
  return "Below 100% of the poverty line: no premium credit under the standard §36B income test. The pre-OBBBA §36B(c)(1)(B) exception (a lawfully present immigrant ineligible for Medicaid treated as at 100% FPL) is not modeled, so this result prices the standard test only. Treas. Reg. §1.36B-2(b)(6) (a household the Exchange estimated at 100%–400% of the poverty line keeps a credit when actual income lands below 100%, provided advance payments were made) is likewise not modeled. Medicaid eligibility is not modeled.";
}

export function acaCreditFor(args: {
  magi: number;
  householdSize: number;
  coverageYear: number;
  benchmarkAnnual: number;
  // Build C scope, as corrected by the engine-audit round-2
  // fix: projected pricing (the plan march, the Playground
  // projection) passes projected: true; a projected coverage
  // year 2027 prices on the 2027 applicable-percentage table
  // (Rev. Proc. 2026-26, published law for that year), while
  // projected years after 2027 price on the 2026 table and
  // never fall back to the 2027 percentages — see
  // acaTableFor in taxLaw.ts. Absent / false is the
  // single-year (specific coverage year) pricing, in which
  // the 2027 table likewise prices for coverage year 2027
  // exactly.
  projected?: boolean;
  // Build v95 (F1): the coverage year whose
  // applicable-percentage table prices the credit. Absent,
  // it is coverageYear — the one parameter served both the
  // guideline row and the table, and every existing caller
  // prices exactly as before. A caller may split the two:
  // coverageYear keeps governing the guideline row (the
  // lookback below), the cliff, and the cliff's start year,
  // while tableYear governs ONLY the acaTableFor lookup.
  // The Playground's "newest" convention is the one split
  // caller: it relabels coverageYear so the lookback lands
  // on the newest guideline row, and passes the real
  // coverage year as tableYear so the relabel never moves
  // the percentage table off the real year.
  tableYear?: number;
}): AcaCreditResult {
  // Coverage-year credits use the PRIOR year's poverty guidelines.
  const fpl = fplFor(args.householdSize, args.coverageYear - 1);
  const cliff = 4 * fpl;
  const pctFpl = fpl > 0 ? (args.magi / fpl) * 100 : 0;
  // Band edges are classified in integer cents, never from
  // the float pctFpl: at an exact edge (MAGI $36,335.60 =
  // 133% of a $27,320 guideline) the float computes
  // 132.99999999999997 and the lower band prices instead of
  // the edge band's initial percentage (round-10 F1). The
  // float pctFpl below is kept only for the interpolation
  // fraction and the reported value.
  const magiCents = Math.round(args.magi * 100);
  const fplCents = Math.round(fpl * 100);
  // The 400% FPL cliff applies from 2026 on. 2025 coverage priced
  // under the enhanced schedule (Rev. Proc. 2024-35), which has
  // NO cliff: above 400% FPL the applicable percentage stays at
  // its 8.5% cap and a credit is still priced (overCliff false).
  const hasCliff = args.coverageYear >= 2026;
  const overCliff = hasCliff && args.magi > cliff;
  const below100Fpl = magiCents < fplCents;
  // NICE-A (Engine Review 6 NICEs, E6 batch): under-138%
  // classifies in integer cents like the band edges above,
  // never from the stored 2dp pctFpl — 1¢ below 138% the
  // stored value rounds up onto 138 and the old pctFpl <
  // 138 gate read false.
  const under138Fpl = magiCents * 100 < 138 * fplCents;
  if (overCliff || below100Fpl) {
    return {
      credit: 0,
      pctFpl: r2(pctFpl),
      applicablePct: 0,
      fpl,
      cliff,
      overCliff,
      below100Fpl,
      under138Fpl,
      eligibilityNote: below100Fpl
        ? acaBelow100Note(args.coverageYear)
        : null,
    };
  }
  const bands = acaTableFor(args.tableYear ?? args.coverageYear, {
    projected: args.projected ?? false,
  });
  const lows = [0, 133, 150, 200, 250, 300];
  let applicablePct = bands[bands.length - 1]?.finalPct ?? 9.96;
  for (let i = 0; i < bands.length; i++) {
    const band = bands[i];
    if (!band) continue;
    // LOWER-INCLUSIVE band edges (Build C; Rev. Proc.
    // 2025-25 §3.01 / Rev. Proc. 2026-26: each band is "at
    // least X% but less than Y%"): income exactly at a
    // band's lower edge takes that band's INITIAL
    // percentage, so a band matches only BELOW its top
    // edge — magiCents * 100 < upToPctFpl * fplCents, never
    // <=. (Before this fix, exactly 133% FPL matched the
    // first band and priced its 2.10% final percentage
    // instead of the second band's 3.14% initial percentage
    // for 2026.)
    // The last band also takes its top edge (exactly
    // 400% still pays a credit; the cliff is the separate
    // overCliff test above) and, in 2025, everything above.
    if (magiCents * 100 < band.upToPctFpl * fplCents || i === bands.length - 1) {
      const lo = lows[i] ?? 0;
      const span = band.upToPctFpl - lo;
      const frac = span > 0 ? Math.min(1, Math.max(0, (pctFpl - lo) / span)) : 0;
      applicablePct = band.initialPct + (band.finalPct - band.initialPct) * frac;
      break;
    }
  }
  const expected = (applicablePct / 100) * args.magi;
  return {
    credit: r2(Math.max(0, args.benchmarkAnnual - expected)),
    pctFpl: r2(pctFpl),
    applicablePct: r2(applicablePct),
    fpl,
    cliff,
    overCliff: false,
    below100Fpl: false,
    under138Fpl,
    eligibilityNote: null,
  };
}

/* ---------------- RMD ---------------- */

export function rmdForYear(args: {
  priorDec31PreTax: number;
  agePrimary: number;
  ageSpouse: number | null;
  birthYearPrimary: number;
  spouseSoleBeneficiary: boolean;
}): { rmd: number; divisor: number | null; table: "joint" | "uniform" | null } {
  const rmdAge = rmdAgeForBirthYear(args.birthYearPrimary);
  if (args.agePrimary < rmdAge || args.priorDec31PreTax <= 0) {
    return { rmd: 0, divisor: null, table: null };
  }
  const useJoint =
    args.spouseSoleBeneficiary &&
    args.ageSpouse != null &&
    args.agePrimary - args.ageSpouse > 10;
  const divisor = useJoint
    ? jointDivisor(args.agePrimary, args.ageSpouse ?? args.agePrimary)
    : uniformDivisor(args.agePrimary);
  return {
    rmd: r2(args.priorDec31PreTax / divisor),
    divisor,
    table: useJoint ? "joint" : "uniform",
  };
}

// One person's own RMD on the Uniform Lifetime Table — the
// survivor's RMD on the combined inherited balance after a
// death (a survivor-year simplification: the survivor is the
// sole owner then, and neither spouse-beneficiary fact speaks
// to an inherited balance). The spouse's own RMD while both
// spouses are alive does NOT come through here any more: it
// runs through rmdForYear with the roles swapped, gated on
// primarySoleBeneficiaryOfSpouse (round-3 fix).
export function uniformRmdFor(args: {
  priorDec31PreTax: number;
  age: number;
  birthYear: number;
}): { rmd: number; divisor: number | null } {
  const rmdAge = rmdAgeForBirthYear(args.birthYear);
  if (args.age < rmdAge || args.priorDec31PreTax <= 0) {
    return { rmd: 0, divisor: null };
  }
  const divisor = uniformDivisor(args.age);
  return { rmd: r2(args.priorDec31PreTax / divisor), divisor };
}

/* ---------------- Fill-to-target ---------------- */

export type FillCeilings = {
  bracketTopPct: number | null; // fill taxable income to the top of this bracket
  irmaaTierCap: number | null; // keep MAGI at or below this tier's ceiling
  ltcgZeroCap: boolean; // keep taxable income within the 0% gains space
  acaCliffCap: boolean; // keep MAGI at or below 400% FPL
  // Era-aware cliff cap: when true (and acaCliffCap is on), the
  // cliff cap defends the line only in years BEFORE the plan's
  // first household-schedule step year; from that year on the cap is off for the
  // year and the year prices undefended. A modifier of
  // acaCliffCap, never a ceiling in its own right — it is
  // deliberately NOT part of ceilingsActive below. Absent on a
  // ceilings object built before this field existed reads as
  // false (every construction site defaults it), so behaviour
  // with the flag off is bit-identical to before.
  acaCliffCapFamilyOnly: boolean;
  magiCap: number | null; // custom $ MAGI cap
  // ACA cliff safety buffer ($): when the cliff cap is on, the
  // targets the fill and the pre-tax draw aim at are the cliff
  // LESS this amount, so a capped year lands at cliff − buffer
  // and a late-year income surprise (a December fund
  // distribution, estimate drift) does not push ACA MAGI $1
  // over the line and forfeit the whole year's premium credit.
  // A modifier of acaCliffCap, never a ceiling in its own
  // right — deliberately NOT part of ceilingsActive below, and
  // it does nothing when the cliff cap is off. Absent / null /
  // 0 reads as no buffer (every construction site defaults
  // it), so an unbuffered plan prices bit-identically to
  // before. The credit itself is still priced by law on the
  // year's ACTUAL acaMagi against the TRUE cliff.
  acaCliffBuffer: number | null;
};

export const NO_CEILINGS: FillCeilings = {
  bracketTopPct: null,
  irmaaTierCap: null,
  ltcgZeroCap: false,
  acaCliffCap: false,
  acaCliffCapFamilyOnly: false,
  magiCap: null,
  acaCliffBuffer: null,
};

export function ceilingsActive(c: FillCeilings): boolean {
  return (
    c.bracketTopPct != null ||
    c.irmaaTierCap != null ||
    c.ltcgZeroCap ||
    c.acaCliffCap ||
    c.magiCap != null
  );
}

// The conversion (in $100 steps, per the design) that brings the
// year exactly to the TIGHTEST active ceiling without crossing
// any of them. Taxable income / MAGI / ACA MAGI are each
// non-decreasing in the conversion, so the steps that respect
// every ceiling form a prefix: the first $100 step that crosses
// a ceiling ends the fill and the previous step is the answer.
// Without a guardrail that answer is found by binary search
// over the prefix (identical result to pricing every step —
// the fixture suite pins fills to the dollar); the sequential
// scan priced up to tens of thousands of steps per simulation,
// which is what made searching six draw orders × the strategy
// set too slow to run. The guardrail variant keeps the
// sequential scan: its stop rule is defined on consecutive
// steps' tax cost and has no closed form.
//
// Optional marginal-rate guardrail (the Lifetime-Tax Optimizer's
// variant): when `guardrailTargetPct` is set, the fill also stops
// at the first $100 step whose own tax cost — the step's increase
// in federal + state tax, which for a $100 step IS the effective
// marginal rate in percent — would exceed the target rate. This
// is what pauses a fill inside the Social Security torpedo zone
// (a 40.7% step inside a 22% fill) and lets it resume once
// benefits are fully phased in and the step rate falls back to
// the bracket rate. With the guardrail unset (every pre-optimizer
// caller) the result is exactly the step scan it always was.
export function fillConversion(args: {
  base: PriceYearInput; // priced with conversion = 0
  ceilings: FillCeilings;
  maxConversion: number;
  acaCliff: number | null; // 400% FPL when the ACA cap is on and priced
  guardrailTargetPct?: number | null;
}): number {
  const { ceilings } = args;
  if (!ceilingsActive(ceilings)) return Math.max(0, Math.floor(args.maxConversion));
  const law = lawForYear(args.base.calendarYear);
  const fs = args.base.filingStatus;
  let taxableCap = Infinity;
  if (ceilings.bracketTopPct != null) {
    const idx = law.rates.indexOf(ceilings.bracketTopPct);
    if (idx >= 0) taxableCap = Math.min(taxableCap, law.brackets[fs][idx] ?? Infinity);
  }
  if (ceilings.ltcgZeroCap) {
    taxableCap = Math.min(taxableCap, law.ltcgZeroTop[fs]);
  }
  let magiCap = Infinity;
  if (ceilings.irmaaTierCap != null) {
    // The cap is the SAME top-of-tier boundary the tier
    // classifier uses — irmaaTierUpTo deflates the second-to-
    // last tier's ceiling (the top tier's floor, fixed through
    // 2028), so a Tier 4 cap binds at the deflated floor, not
    // the raw law-row ceiling.
    magiCap = Math.min(
      magiCap,
      irmaaTierUpTo(
        ceilings.irmaaTierCap,
        fs,
        law,
        args.base.calendarYear,
        args.base.inflationPct,
      ),
    );
  }
  if (ceilings.magiCap != null) magiCap = Math.min(magiCap, ceilings.magiCap);
  // The ACA cliff caps ACA household income (§36B MAGI), not the
  // IRMAA MAGI — a separate cap checked against acaMagi. The
  // safety buffer lowers the TARGET below the true cliff (the
  // caller still passes the true cliff; the credit is priced
  // on actual MAGI against it elsewhere) — floored at 0, where
  // no conversion step can respect the cap and the fill is $0.
  let acaMagiCap = Infinity;
  if (ceilings.acaCliffCap) {
    if (args.acaCliff != null) {
      acaMagiCap = Math.max(
        0,
        args.acaCliff - Math.max(0, ceilings.acaCliffBuffer ?? 0),
      );
    } else {
      // ACA is inactive this year (nobody under 65, or spouse
      // status unknown), so there is no cliff to cap at. If the
      // ACA cap is the ONLY ceiling switched on, it must not
      // silently become "no cap at all" and drain the whole
      // pre-tax balance — the fill converts $0. When other
      // ceilings are also active, they govern on their own.
      const otherCeilingsActive =
        ceilings.bracketTopPct != null ||
        ceilings.irmaaTierCap != null ||
        ceilings.ltcgZeroCap ||
        ceilings.magiCap != null;
      if (!otherCeilingsActive) return 0;
    }
  }
  const guardrailTarget = args.guardrailTargetPct ?? null;
  let prevStepTax: number | null = null;
  if (guardrailTarget != null) {
    const p0 = priceYear({ ...args.base, conversion: 0 });
    prevStepTax = p0.federalTax + p0.stateTax;
  }
  const maxSteps = Math.floor(Math.max(0, args.maxConversion) / 100);
  if (guardrailTarget == null) {
    const respectsCaps = (conv: number): boolean => {
      const p = priceYear({ ...args.base, conversion: conv });
      return (
        p.taxableIncome <= taxableCap + 0.005 &&
        p.magi <= magiCap + 0.005 &&
        p.acaMagi <= acaMagiCap + 0.005
      );
    };
    let lo = 0;
    let hi = maxSteps;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (respectsCaps(mid * 100)) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return lo * 100;
  }
  let best = 0;
  for (let step = 1; step <= maxSteps; step++) {
    const conv = step * 100;
    const p = priceYear({ ...args.base, conversion: conv });
    if (guardrailTarget != null && prevStepTax != null) {
      const stepRate = p.federalTax + p.stateTax - prevStepTax;
      if (stepRate > guardrailTarget + 0.005) break;
    }
    if (p.taxableIncome > taxableCap + 0.005) break;
    if (p.magi > magiCap + 0.005) break;
    if (p.acaMagi > acaMagiCap + 0.005) break;
    best = conv;
    prevStepTax = p.federalTax + p.stateTax;
  }
  return best;
}

/* ---------------- Spending draw order ----------------
   After the year's RMD — forced out of Pre-tax first under
   every order; it is legally required and is never part of the
   choice — a year's spending deficit is drawn from the three
   buckets in the plan's draw order. The order governs SPENDING
   draws only: tax and IRMAA keep their existing sourcing
   (surplus cash first, then Taxable down to the
   protect-minimum when paying from Taxable, then withheld
   from the conversion), and the protect-minimum floor applies
   identically under every order. The default is the order the
   engine always used: Taxable → Pre-tax → Roth. */

export type DrawBucket = "taxable" | "pretax" | "roth";
export type DrawOrder = readonly [DrawBucket, DrawBucket, DrawBucket];

const DRAW_BUCKET_LABELS: Record<DrawBucket, string> = {
  taxable: "Taxable",
  pretax: "Pre-tax",
  roth: "Roth",
};

export const DRAW_ORDER_OPTIONS: { key: string; order: DrawOrder }[] = [
  { key: "taxable-pretax-roth", order: ["taxable", "pretax", "roth"] },
  { key: "taxable-roth-pretax", order: ["taxable", "roth", "pretax"] },
  { key: "pretax-taxable-roth", order: ["pretax", "taxable", "roth"] },
  { key: "pretax-roth-taxable", order: ["pretax", "roth", "taxable"] },
  { key: "roth-taxable-pretax", order: ["roth", "taxable", "pretax"] },
  { key: "roth-pretax-taxable", order: ["roth", "pretax", "taxable"] },
];

export const DEFAULT_DRAW_ORDER: DrawOrder = ["taxable", "pretax", "roth"];
export const DEFAULT_DRAW_ORDER_KEY = "taxable-pretax-roth";
export const ALL_DRAW_ORDERS: DrawOrder[] = DRAW_ORDER_OPTIONS.map((o) => o.order);

export function drawOrderKey(order: DrawOrder): string {
  return order.join("-");
}

export function drawOrderFromKey(key: string | null | undefined): DrawOrder {
  return DRAW_ORDER_OPTIONS.find((o) => o.key === key)?.order ?? DEFAULT_DRAW_ORDER;
}

export function drawOrderLabel(order: DrawOrder): string {
  return order.map((b) => DRAW_BUCKET_LABELS[b]).join(" → ");
}

// The draw order in effect for a plan year: drawOrderAfter
// once the primary's age reaches drawOrderSwitchAge, the base
// drawOrder before that — and at every age when either switch
// field is blank (the switch is inert then, bit-identical to
// the pre-switch engine). The switch year itself already uses
// the after-order.
export function effectiveDrawOrder(
  inputs: RothPlanInputs,
  agePrimary: number,
): DrawOrder {
  if (
    inputs.drawOrderSwitchAge != null &&
    inputs.drawOrderAfter != null &&
    agePrimary >= inputs.drawOrderSwitchAge
  ) {
    return inputs.drawOrderAfter;
  }
  return inputs.drawOrder;
}

/* ---------------- The plan simulation ---------------- */

// One taxable basis tier (lot): sharePct is this tier's share
// of the combined taxable pool (taxable + cash), basisPct the
// share of THIS tier that is already-taxed basis. See
// RothPlanInputs.taxableTiers for the sale-order rules.
export type TaxableTier = { sharePct: number; basisPct: number };

// The engine's per-tier ledger state: balance and basis
// dollars for one tier. `inflow` marks the synthetic tier that
// The march's tier shape is the shared tier entry plus the
// march's own flags: `inflow` marks the tier that collects
// after-tax inflows (surplus sweeps, settlement credits,
// harvest credits) at 100% basis — new money is its own lot,
// merged into that one tier across years. `cash` marks the
// CASH tier for the spend-from-cash sleeve (see
// RothPlanInputs.spendFromCashPct): the first tier whose
// starting basis % is 100 — on a record whose tiers split the
// snapshot cash out as its own lot, that tier's balance IS
// the cash portion of the pool. The sale and yield step-up
// transforms live in ./tierLedger, shared with the roll.
type TierLedger = TierLedgerEntry & { inflow: boolean; cash?: boolean };

// Indexed tier read under noUncheckedIndexedAccess: cashTierIndex is
// a findIndex result, so >= 0 proves it in range — in the committed
// ledger and in a settlement's same-length copy alike — and the
// helper says so once instead of a `!` at every use site. The throw
// is unreachable wherever the caller's >= 0 guard holds; it fails
// loudly instead of reading `.bal` off undefined if that invariant
// ever breaks.
function tierAt(tiers: TierLedger[], index: number): TierLedger {
  const tier = tiers[index];
  if (tier === undefined) {
    throw new Error(
      `tier index ${index} out of range for a ${tiers.length}-tier ledger`,
    );
  }
  return tier;
}

function buyIntoTiers(tiers: TierLedger[], amount: number): void {
  if (amount <= 0) return;
  const existing = tiers.find((t) => t.inflow);
  if (existing) {
    existing.bal += amount;
    existing.basis += amount;
  } else {
    tiers.push({ bal: amount, basis: amount, inflow: true });
  }
}

// Step a tier ledger's basis up by `amount` (the harvest's
// rebuy): the harvested gain is added to the LOWEST-ratio
// tiers first — the tiers the harvest sold from — capped at
// each tier's own unrealized gain, so no tier's basis ever
// passes its balance.
function stepUpTiers(tiers: TierLedger[], amount: number): void {
  if (amount <= 0) return;
  const ranked = tiers
    .map((t) => ({ tier: t, ratio: t.bal > 0 ? t.basis / t.bal : 1 }))
    .sort((a, b) => a.ratio - b.ratio);
  let remaining = amount;
  for (const { tier: t } of ranked) {
    if (remaining <= 0) break;
    const room = Math.max(0, t.bal - t.basis);
    const add = Math.min(room, remaining);
    t.basis += add;
    remaining -= add;
  }
}

// Clamp a committed tier ledger to the balance it describes:
// the tier balances summing to the settled balance, every
// tier's basis floored at $0. A basis is dollars paid and
// may exceed its tier's balance when the tier is underwater
// (a decline shrank the balance, not the basis) — the
// reconciler never caps a basis at its tier's balance, so a
// recovery does not invent a gain. Reconciliation only ever
// moves float dust on a correctly mirrored ledger; it exists
// so no path can commit a ledger whose balances drift from
// the settled taxable balance.
// A shortfall (tier balances under the settled balance) lands
// on the inflow tier — or the largest tier when no inflow tier
// exists yet — as balance with no basis; an excess comes off
// the tiers pro-rata, each tier's basis following its balance
// down proportionally (the basis ratio is preserved — the
// excess is a balance reconciliation, not a decline).
function clampTierLedgerToBalance(
  tiers: TierLedger[],
  settledBalance: number,
): void {
  const target = Math.max(0, settledBalance);
  let total = tiers.reduce((s, t) => s + Math.max(0, t.bal), 0);
  if (total > target && total > 0) {
    const scale = target / total;
    for (const t of tiers) {
      const bal = Math.max(0, t.bal) * scale;
      t.basis = t.bal > 0 ? t.basis * (bal / t.bal) : 0;
      t.bal = bal;
    }
    total = target;
  } else if (total < target) {
    const shortfall = target - total;
    const host =
      tiers.find((t) => t.inflow) ??
      tiers.reduce<TierLedger | null>(
        (best, t) => (best == null || t.bal > best.bal ? t : best),
        null,
      );
    if (host) {
      host.bal += shortfall;
      total = target;
    }
  }
  for (const t of tiers) {
    t.bal = Math.max(0, t.bal);
    // Floor only — never a cap at the tier's balance: an
    // underwater tier's basis exceeds its balance, and that
    // basis is dollars paid that a recovery must not turn
    // into a fictitious gain.
    t.basis = Math.max(0, t.basis);
  }
}

// One priced year in the IRMAA lookback record (Build E):
// the year's MAGI together with the filing status that
// year's tax return was filed under. SSA determines a
// premium year's IRMAA from the return filed two years
// earlier, using the filing status on THAT return (SSA
// POMS HI 01101.010 / HI 01101.020; 20 CFR 418.1135), so
// the lookback record carries the status alongside the
// MAGI — a MAGI alone cannot be graded once a household's
// filing status changes (a spouse's death, above all).
export type IrmaaLookbackSeedEntry = {
  year: number;
  magi: number;
  filingStatus: FilingStatus;
};

/* ---------------- ACA household schedule ----------------
   The household's marketplace size over time (MULTI-STEP ACA
   HOUSEHOLD SCHEDULE build): an ordered list of steps, each
   { fromYear, householdSize } — from fromYear on, the ACA
   household size is that step's size, until a later step
   replaces it. The size governing a plan year is the LAST
   step whose fromYear is at or before the year; years before
   the first step (and every year of a plan with no steps)
   are governed by the plan's initial acaHouseholdSize. Steps
   are stored sorted ascending by fromYear with one size per
   year (resolveAcaHouseholdSchedule below is the one
   sanitizer every reader runs). Sizes are generic person
   counts 1–20; any number of steps is supported.

   This schedule REPLACES the single step-down the engine
   priced before (acaStepDownYear + acaHouseholdSizeAfter).
   Migration: a record written before this build, carrying
   the old pair, resolves to a ONE-ENTRY schedule — the
   initial size until the step year, the after size from the
   step year — which prices bit-identically to the old pair
   in every year (the migration-equivalence fixture in
   taxFixtures.ts pins it to the cent). */
export type AcaHouseholdStep = {
  fromYear: number;
  householdSize: number;
};

// The size governing one plan year (see the schedule note
// above): the last step in force, else the initial size.
// Deliberately independent of survivor state — the march's
// survivor rule (household of 1 after a death) applies on
// top of this, exactly as it applied on top of the old
// step-down.
export function acaHouseholdSizeForYear(
  initialSize: number,
  schedule: readonly AcaHouseholdStep[] | null | undefined,
  year: number,
): number {
  let size = initialSize;
  if (schedule) {
    for (const step of schedule) {
      if (year >= step.fromYear) size = step.householdSize;
    }
  }
  return size;
}

// The first year the household steps away from its initial
// size — the schedule's first step year, or null when there
// are no steps. The era-aware cliff cap keys on this year
// exactly as it keyed on the old single step-down year: the
// cap defends the cliff only in years BEFORE it (the years
// governed by the initial size) and is off from it on, in
// every later step's years too — so a migrated one-entry
// schedule keeps the old behavior bit-identically, and the
// ACA credit is never touched by the gate: it always reads
// the year's governing size.
export function acaFirstStepYear(
  schedule: readonly AcaHouseholdStep[] | null | undefined,
): number | null {
  return schedule != null && schedule.length > 0
    ? (schedule[0]?.fromYear ?? null)
    : null;
}

const ACA_SCHEDULE_MAX_STEPS = 40;
function acaStepYearOk(v: number | null | undefined): v is number {
  return (
    typeof v === "number" &&
    Number.isInteger(v) &&
    v >= 1900 &&
    v <= 2200
  );
}
function acaStepSizeOk(v: number | null | undefined): v is number {
  return (
    typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 20
  );
}

/* The ONE resolver every reader of a saved-shape record runs
   to get the schedule the engine prices: it sanitizes the
   record's acaHouseholdSchedule (well-formed entries only —
   an integer year 1900–2200 and an integer size 1–20 —
   sorted ascending by year, a later entry winning a repeated
   year, capped at 40 steps) and, when the record carries NO
   usable schedule (a record written before this build),
   synthesizes the one-entry migration schedule from the
   legacy pair (acaStepDownYear / acaHouseholdSizeAfter, the
   after size falling back to the initial size, then to 1 —
   the same fallbacks planInputsFromSaved applied to the old
   pair). No schedule and no legacy step year = null = the
   initial size governs every year. */
export function resolveAcaHouseholdSchedule(src: {
  acaHouseholdSchedule?: readonly AcaHouseholdStep[] | null;
  acaHouseholdSizeAfter?: number | null;
  acaStepDownYear?: number | null;
  acaHouseholdSize?: number | null;
}): AcaHouseholdStep[] | null {
  const raw = src.acaHouseholdSchedule;
  if (Array.isArray(raw) && raw.length > 0) {
    const byYear = new Map<number, number>();
    for (const entry of raw) {
      if (entry == null || typeof entry !== "object") continue;
      if (!acaStepYearOk(entry.fromYear) || !acaStepSizeOk(entry.householdSize))
        continue;
      byYear.set(entry.fromYear, entry.householdSize);
    }
    if (byYear.size > 0) {
      return [...byYear.entries()]
        .sort((a, b) => a[0] - b[0])
        .slice(0, ACA_SCHEDULE_MAX_STEPS)
        .map(([fromYear, householdSize]) => ({ fromYear, householdSize }));
    }
  }
  if (acaStepYearOk(src.acaStepDownYear)) {
    const size = acaStepSizeOk(src.acaHouseholdSizeAfter)
      ? src.acaHouseholdSizeAfter
      : acaStepSizeOk(src.acaHouseholdSize)
        ? src.acaHouseholdSize
        : 1;
    return [{ fromYear: src.acaStepDownYear, householdSize: size }];
  }
  return null;
}

/* ---------------- Roth distribution ordering (Engine Review C9,
   Build 2 — W3) ----------------
   A Roth distribution is ordered by law (IRS Pub. 590-B (2025),
   "Ordering Rules for Distributions"; Reg. §1.408A-6 Q&A-8):
   regular contributions first, then conversion / rollover
   contributions FIFO (within each lot the TAXABLE portion
   first, then the nontaxable portion), then earnings. The
   consequences, per dollar:
   · Contributions: always tax-free, never penalized.
   · Conversion lot, owner under 59½ and the lot inside its
     own 5-taxable-year period (lot year Y → within while the
     distribution year < Y + 5; Pub. 590-B, "Distributions of
     conversion and certain rollover contributions within
     5-year period"): 10% additional tax on the TAXABLE
     portion withdrawn, no income (already taxed on
     conversion). At/after 59½, or lot age ≥ 5: free.
   · Earnings: free only when the distribution is QUALIFIED —
     owner 59½ or older AND the 5-taxable-year period from the
     owner's first Roth year is met (distribution year ≥
     firstYear + 5; §408A(d)(2), Pub. 590-B "What Are Qualified
     Distributions?"). Otherwise ordinary income, plus 10%
     when under 59½ (Pub. 590-B, "Other early distributions").
   Earnings is RESIDUAL — balance − (contributions + unwithdrawn
   lots) — so growth accrues to earnings automatically and no
   separate earnings tracking exists.
   The ledger is per owner (primary / spouse) and per account
   (Roth IRA / designated Roth employer plan, §402A(d)(2) —
   each employer plan carries its own 5-taxable-year period of
   participation). Draws consume the primary's ledgers first,
   then the spouse's (the march's primary-first sourcing, as
   for pre-tax), and within an owner the IRA ledger before the
   employer ledger. Conversions the march itself makes append
   a lot to the converting owner's IRA ledger: lot amount = the
   amount actually reaching Roth after withholding, all of it
   taxable (the conversion was pre-tax money; a
   non-deductible-basis input does not exist yet — scope
   boundary, do not invent one).
   ROLLOVER CLOCK RULE (verified against IRS Pub. 590-B and
   the IRS "Retirement plans FAQs on designated Roth
   accounts"): when a designated Roth account rolls into a
   Roth IRA, the time the funds spent in the designated Roth
   account does NOT count toward the Roth IRA's 5-taxable-year
   period; the merged period begins with the EARLIER of the
   Roth IRA's own first-contribution year and the taxable year
   the rollover contribution is made (Reg. §1.408A-6 Q&A-4) —
   so a rollover starts the IRA clock in the rollover year
   when no earlier IRA clock exists, and never backdates it
   to the designated Roth account's first year. See
   mergeRothLedgersForRollover.
   SURVIVOR CLOCK RULE: the march combines balances onto the
   survivor (treats-as-own). Under Reg. §1.408A-6 Q&A-7(b) the
   merged 5-taxable-year period ends at the EARLIER of the
   decedent's period and the survivor's own — so the merged
   first year is the earlier of the two. Once the account is
   the survivor's own, the death event no longer qualifies a
   distribution and the §72(t) death exception no longer
   applies to the survivor's draws; the survivor's own age
   governs. (The "keeps it inherited" alternative, where the
   death exception would apply and the decedent's clock
   governs, is not modeled — the march has no
   inherited-vs-own election input.)
   UNKNOWN BASIS (the landing default): absent = today's
   pricing, bit-identical — a draw prices $0 income and $0
   penalty, with the year's rothBasisUnknown flag saying the
   $0 is unknown, not computed. A ledger counts as KNOWN only
   when its opening contributions AND its opening lots were
   both entered (or its opening balance is $0, which fixes
   both at $0 by construction); march-created lots are always
   known. Partial knowledge prices what it can: entered
   contributions shelter draws up to their amount, and only
   the dollars past them are flagged unknown. An entered
   first year of null with earnings reached prices the
   earnings as ordinary income (the non-qualified direction)
   with the flag set — never a silent $0. Basis is NEVER
   defaulted to the full balance: that would silently bless
   the mispricing this build fixes. */

export type RothConversionLotInput = {
  year: number; // taxable year of the conversion / rollover
  taxableAmount: number; // dollars included in income on conversion
  nontaxableAmount: number; // dollars of basis converted
};

// The saved record's form of a conversion lot (actions.ts /
// rothSeed.ts): the same lot, money in integer cents — the
// saved record stores money in cents throughout. planInputsFromSaved
// converts each lot to engine dollars (cents / 100).
export type RothConversionLotSaved = {
  year: number;
  taxableAmountCents: number;
  nontaxableAmountCents: number;
};

export type RothAccountLedger = {
  balance: number;
  contributions: number; // remaining regular-contribution basis
  lots: { year: number; taxable: number; nontaxable: number }[];
  firstYear: number | null; // qualified-distribution clock start
  known: boolean; // opening composition entered (or balance $0)
};

export type RothOwnerLedger = {
  ira: RothAccountLedger;
  employer: RothAccountLedger;
};

export function rothLedgerEarnings(led: RothAccountLedger): number {
  const lots = led.lots.reduce((s, l) => s + l.taxable + l.nontaxable, 0);
  return Math.max(0, led.balance - led.contributions - lots);
}

export function cloneRothAccountLedger(
  led: RothAccountLedger,
): RothAccountLedger {
  return {
    balance: led.balance,
    contributions: led.contributions,
    lots: led.lots.map((l) => ({ ...l })),
    firstYear: led.firstYear,
    known: led.known,
  };
}

export function cloneRothOwnerLedger(led: RothOwnerLedger): RothOwnerLedger {
  return {
    ira: cloneRothAccountLedger(led.ira),
    employer: cloneRothAccountLedger(led.employer),
  };
}

export function initRothAccountLedger(
  balance: number,
  contributions: number | null | undefined,
  lots: RothConversionLotInput[] | null | undefined,
  firstYear: number | null | undefined,
): RothAccountLedger {
  const bal = Math.max(0, balance);
  const known =
    (contributions != null && lots != null) || bal <= 0;
  // Clamp the entered contributions to the balance (the
  // Build-1 eligible-ledger rule): an entered basis larger
  // than the pool it describes cannot shelter more dollars
  // than the pool holds. An unentered basis stays unknown.
  let contrib =
    contributions == null ? 0 : Math.min(Math.max(0, contributions), bal);
  // Clamp the entered lots FIFO to what is left after the
  // contributions: the earliest lots survive, later lots are
  // truncated to fit (a lot split across the boundary keeps
  // its taxable portion first — the ordering rule's own
  // within-lot order). An unentered lot list stays unknown.
  const kept: { year: number; taxable: number; nontaxable: number }[] = [];
  if (lots != null) {
    let room = Math.max(0, bal - contrib);
    for (const raw of [...lots].sort((a, b) => a.year - b.year)) {
      if (room <= 0) break;
      const taxable = Math.max(0, raw.taxableAmount);
      const nontaxable = Math.max(0, raw.nontaxableAmount);
      const total = taxable + nontaxable;
      if (total <= 0) continue;
      const take = Math.min(total, room);
      const takeTaxable = Math.min(taxable, take);
      kept.push({
        year: raw.year,
        taxable: takeTaxable,
        nontaxable: take - takeTaxable,
      });
      room -= take;
    }
  }
  if (contributions == null) contrib = 0;
  return {
    balance: bal,
    contributions: contrib,
    lots: kept,
    firstYear: firstYear ?? null,
    known,
  };
}

// Split one owner's entered contribution basis across the
// owner's two accounts in proportion to their starting
// balances (the allocation rule when the record enters one
// basis per owner, not one per account): an account holding
// none of the balance holds none of the basis; a single
// account holds it all. The split is computed once, at
// march start (and at roll handoff) — later draws consume
// the split ledgers, never re-split.
export function splitRothBasisAcrossAccounts(
  basis: number | null | undefined,
  iraBalance: number,
  employerBalance: number,
): { ira: number | null; employer: number | null } {
  if (basis == null) return { ira: null, employer: null };
  const total = Math.max(0, iraBalance) + Math.max(0, employerBalance);
  if (total <= 0) return { ira: 0, employer: 0 };
  const iraShare = Math.max(0, iraBalance) / total;
  return {
    ira: Math.max(0, basis) * iraShare,
    employer: Math.max(0, basis) * (1 - iraShare),
  };
}

export type RothDebitOutcome = {
  drawn: number; // dollars actually debited (≤ the request)
  income: number; // ordinary income priced (non-qualified earnings)
  penalty: number; // §72(t) 10% priced (conversion lots + earnings)
  unknown: boolean; // any drawn dollar priced on unknown composition
};

function debitRothAccountLedger(
  led: RothAccountLedger,
  amount: number,
  ctx: { year: number; age: number },
): RothDebitOutcome {
  const take = Math.min(Math.max(0, amount), Math.max(0, led.balance));
  // No backstop call on this early return: it debits nothing,
  // so it cannot create a $0 balance with standing composition
  // — every path that CAN reduce a balance to $0 has its own
  // backstop (see mergeRothOwnerLedgers).
  if (take <= 0) return { drawn: 0, income: 0, penalty: 0, unknown: false };
  led.balance = Math.max(0, led.balance - take);
  let remaining = take;
  let income = 0;
  let penalty = 0;
  let unknown = false;
  if (!led.known) {
    // Unknown composition: the landing default — the WHOLE
    // draw prices $0 and the flag says so, even when the
    // draw provably exceeds the unknown tier and reaches
    // known lots. Entered contributions still shelter draws
    // up to their amount (partial knowledge prices what it
    // can), but entered lots are NOT consumed by an unknown
    // draw, and no penalty is priced on the determinable lot
    // portion — that unpriced penalty is the known, flagged
    // cost of the bit-identical landing default, not
    // something that "cannot be shown": a draw larger than
    // the unknown opening balance provably reaches the lots
    // behind it (the partial-knowledge case: a $230,000 draw
    // against a $61,000 unknown opening reaches $169,000 of
    // the march-appended lot, whose penalty goes unpriced).
    // INVARIANT BREAK: after an unknown over-draw, surviving
    // lots can exceed the balance (phantom lots — the case
    // above leaves the lot standing against a $0 balance).
    // This is inert today: `known` is set only at init and
    // in merges (AND of sides) and is never recomputed from
    // the balance mid-march, so a phantom lot can never flip
    // a ledger to known and price later; the five-year-clock
    // derivation is gated on both IRA ledgers being known,
    // so the legacy fallback shields the display; and
    // rothLedgerEarnings clamps the residual at 0. A future
    // lots-reader must NOT assume lots sum to at most the
    // balance on an unknown ledger.
    if (led.contributions > 0) {
      const fromContrib = Math.min(remaining, led.contributions);
      led.contributions -= fromContrib;
      remaining -= fromContrib;
    }
    if (remaining > 0) unknown = true;
    // Backstop (C9 Build 2 fix 3): a take that exhausts the
    // balance clears any composition left standing (the
    // post-decline case — see clearEmptyRothAccountLedger).
    clearEmptyRothAccountLedger(led);
    return { drawn: take, income: 0, penalty: 0, unknown };
  }
  // 1. Regular contributions — always free.
  if (remaining > 0 && led.contributions > 0) {
    const fromContrib = Math.min(remaining, led.contributions);
    led.contributions -= fromContrib;
    remaining -= fromContrib;
  }
  // 2. Conversion lots, FIFO; within a lot the taxable
  // portion first (Pub. 590-B ordering rule 2.1). The 10%
  // prices on the taxable portion withdrawn while the owner
  // is under 59½ and the lot is inside its own 5-year
  // period — never on the nontaxable portion, never at or
  // after 59½, never once the lot is 5 years old.
  for (const lot of led.lots) {
    if (remaining <= 0) break;
    const lotTotal = lot.taxable + lot.nontaxable;
    if (lotTotal <= 0) continue;
    const fromLot = Math.min(remaining, lotTotal);
    const fromTaxable = Math.min(fromLot, lot.taxable);
    const fromNontaxable = fromLot - fromTaxable;
    lot.taxable = Math.max(0, lot.taxable - fromTaxable);
    lot.nontaxable = Math.max(0, lot.nontaxable - fromNontaxable);
    if (fromTaxable > 0 && ctx.age < 59.5 && ctx.year < lot.year + 5) {
      penalty = r2(penalty + r2(fromTaxable * 0.1));
    }
    remaining -= fromLot;
  }
  led.lots = led.lots.filter((l) => l.taxable + l.nontaxable > 0);
  // 3. Earnings (residual). Qualified — owner 59½+ AND the
  // 5-year period from the first year met — is free;
  // otherwise ordinary income, plus 10% under 59½. An
  // unentered first year cannot establish qualified, so the
  // earnings price as income (the non-qualified direction)
  // with the flag set.
  if (remaining > 0) {
    // Earnings is the residual: the balance was already
    // debited by the whole take above, so the earnings still
    // standing are (balance + remaining) − contributions −
    // lots — the take's not-yet-sourced part added back.
    const lotsSum = led.lots.reduce(
      (s, l) => s + l.taxable + l.nontaxable,
      0,
    );
    const earnings = Math.max(
      0,
      led.balance + remaining - led.contributions - lotsSum,
    );
    const fromEarnings = Math.min(remaining, earnings);
    if (fromEarnings > 0) {
      const qualified =
        ctx.age >= 59.5 &&
        led.firstYear != null &&
        ctx.year >= led.firstYear + 5;
      if (!qualified) {
        income = r2(income + fromEarnings);
        if (ctx.age < 59.5) {
          penalty = r2(penalty + r2(fromEarnings * 0.1));
        }
        if (led.firstYear == null) unknown = true;
      }
      remaining -= fromEarnings;
    }
  }
  // Backstop (C9 Build 2 fix 3): see the unknown branch above.
  clearEmptyRothAccountLedger(led);
  return { drawn: take, income: r2(income), penalty: r2(penalty), unknown };
}

// Silently reduce one account ledger's balance by `amount`,
// consuming composition in the SAME order as
// debitRothAccountLedger — regular contributions first,
// then conversion lots FIFO (taxable portion first within
// a lot), then earnings (the residual, implicit in the
// balance: the balance was already reduced by the whole
// take, so whatever remains after contributions and lots
// is earnings consumed). Unlike debitRothAccountLedger
// this prices NOTHING — no income, no penalty, no unknown
// flag. Its only caller is the top-up shrink in
// settleRound, whose penalty was already priced once by
// the gross-up, so pricing here would double-count it.
// Lots are consumed regardless of `known`: the shrink
// reconciles dollars that have already left (the lot step
// beside it already shrinks the appended lot on an unknown
// ledger too) — the Fix 1 no-consume rule governs priced
// debits, not this reconciliation. Returns the amount left
// unconsumed (the ledger held less than the request).
// INVARIANT: after this call, balance $0 ⟹ contributions $0
// and no lot stands against a $0 balance on a KNOWN ledger
// (lots stay on an UNKNOWN ledger, per the Fix 1 design).
// The take alone cannot guarantee it: a post-decline ledger
// can enter with contributions ABOVE the balance (a
// negative-return year shrank the balance while basis
// deliberately survived, exactly like the taxable basis
// beside it), so exhausting the balance leaves composition
// standing. The clearEmptyRothAccountLedger calls are the
// guarantee — one on the take path below AND one above the
// `take <= 0` early return (C9 Build 2 fix 5 — Pass 6
// SHOULD-1: a ledger entered already at $0 with standing
// composition used to early-return with the composition
// standing, because the call below never ran). Either call
// zeroes whatever the take could not consume whenever the
// balance is $0, and both are no-ops whenever the balance is
// positive or composition is already clear. Note the
// invariant is per-call, not per-path: the top-up's LOT step
// zeroes a balance without calling this function at all, so
// settleRound calls the backstop on both IRA legs after the
// lot-step/residual block (fix 5) — see the call site there.
export function shrinkRothAccountLedgerBalance(
  led: RothAccountLedger,
  amount: number,
): number {
  const left = Math.max(0, amount);
  const take = Math.min(left, Math.max(0, led.balance));
  // The backstop runs on this exit too (C9 Build 2 fix 5 —
  // Pass 6 SHOULD-1): a ledger entered already at $0 with
  // standing composition must be cleared even though the take
  // is $0 — before Fix 5 the early return skipped the
  // backstop, so {balance $0, contributions $40, lot 2024
  // $50} shrunk $30 left the composition standing (the
  // reviewer's (z)/(z2)). A no-op whenever the balance is
  // positive or composition is already clear.
  if (take <= 0) {
    clearEmptyRothAccountLedger(led);
    return left;
  }
  led.balance = Math.max(0, led.balance - take);
  let remaining = take;
  if (remaining > 0 && led.contributions > 0) {
    const fromContrib = Math.min(remaining, led.contributions);
    led.contributions -= fromContrib;
    remaining -= fromContrib;
  }
  for (const lot of led.lots) {
    if (remaining <= 0) break;
    const lotTotal = lot.taxable + lot.nontaxable;
    if (lotTotal <= 0) continue;
    const fromLot = Math.min(remaining, lotTotal);
    const fromTaxable = Math.min(fromLot, lot.taxable);
    lot.taxable = Math.max(0, lot.taxable - fromTaxable);
    lot.nontaxable = Math.max(0, lot.nontaxable - (fromLot - fromTaxable));
    remaining -= fromLot;
  }
  led.lots = led.lots.filter((l) => l.taxable + l.nontaxable > 0);
  // Earnings are the residual — nothing to do: the balance
  // was already reduced by the whole take, so any remaining
  // after contributions and lots is earnings consumed.
  // The backstop (C9 Build 2 fix 4 — Pass 5 SHOULD-1): the
  // take alone cannot clear a post-decline ledger, so a
  // shrink to $0 clears whatever composition stands.
  clearEmptyRothAccountLedger(led);
  return left - take;
}

// Backstop for the balance/contributions invariant (see
// shrinkRothAccountLedgerBalance): whenever a ledger's
// balance reaches $0 by a path that does not itself consume
// composition, clear the composition that no longer has
// dollars behind it. The paths that call it are the year-end
// growth — a −100% return zeroes the balance while basis
// stands (the schema allows −100 at the save boundary, and
// it "prices a wipeout") — a debit that exhausts a
// balance whose basis exceeds it (a negative-return year
// can shrink the balance below the standing basis — basis
// deliberately survives declines, exactly like the taxable
// basis beside it, so only the exhaustion clears it) — and
// the top-up residual shrink, whose take consumes
// composition first but cannot clear a post-decline ledger
// whose balance sits below its standing basis (C9 Build 2
// fix 4 — Pass 5 SHOULD-1) — and the top-up LOT step
// (C9 Build 2 fix 5 — Pass 6 SHOULD-1): the lot step
// zeroes a balance while shrinking only the appended lot,
// consuming NO composition at all, so settleRound calls the
// backstop on both IRA legs after the lot-step/residual
// block — including the shrinkLeft = 0 sub-case, where the
// residual never runs — and the residual shrink itself now
// calls it on its take-$0 early return, so a ledger entered
// already at $0 is cleared too. On a
// KNOWN ledger the lots go too (a lot standing against $0
// would price on a later draw); on an UNKNOWN ledger the
// lots stay — the Fix 1 landing default (unknown draws
// never consume lots; the phantom is inert — `known` is
// never recomputed from the balance mid-march, and the
// merge drops a $0 side's lots). A no-op whenever the
// balance is positive, and whenever the balance is $0
// with composition already clear.
export function clearEmptyRothAccountLedger(led: RothAccountLedger): void {
  if (led.balance > 0) return;
  led.contributions = 0;
  if (led.known) led.lots = [];
}

// Debit across one owner's two accounts — IRA first, then
// the employer plan — and combine the outcome.
export function debitRothOwnerLedger(
  owner: RothOwnerLedger,
  amount: number,
  ctx: { year: number; age: number },
): RothDebitOutcome {
  const first = debitRothAccountLedger(owner.ira, amount, ctx);
  const second =
    first.drawn < amount
      ? debitRothAccountLedger(owner.employer, amount - first.drawn, ctx)
      : { drawn: 0, income: 0, penalty: 0, unknown: false };
  return {
    drawn: first.drawn + second.drawn,
    income: r2(first.income + second.income),
    penalty: r2(first.penalty + second.penalty),
    unknown: first.unknown || second.unknown,
  };
}

// Debit across both owners — primary first, then the spouse
// (the march's primary-first sourcing, as for pre-tax) —
// each on their own age.
function debitRothLedgers(
  ledP: RothOwnerLedger,
  ledS: RothOwnerLedger,
  amount: number,
  ctx: { year: number; agePrimary: number; ageSpouse: number | null },
): RothDebitOutcome {
  const first = debitRothOwnerLedger(ledP, amount, {
    year: ctx.year,
    age: ctx.agePrimary,
  });
  const second =
    first.drawn < amount && ctx.ageSpouse != null
      ? debitRothOwnerLedger(ledS, amount - first.drawn, {
          year: ctx.year,
          age: ctx.ageSpouse,
        })
      : { drawn: 0, income: 0, penalty: 0, unknown: false };
  return {
    drawn: first.drawn + second.drawn,
    income: r2(first.income + second.income),
    penalty: r2(first.penalty + second.penalty),
    unknown: first.unknown || second.unknown,
  };
}

// Merge two owners' ledgers onto one side (the survivor
// combine): contributions add, lots concatenate in FIFO
// order, balances add; the merged 5-year clock is the
// EARLIER of the two first years (Reg. §1.408A-6 Q&A-7(b) —
// treats-as-own). A side whose composition was unknown
// keeps the merged ledger unknown (its dollars cannot be
// told apart from the known side's) — UNLESS that side
// holds $0 (C9 Build 2 fix 2 — SHOULD-1): a $0 side
// contributed no dollars, so it contributes NOTHING to the
// merge — its unknown composition cannot poison the merged
// ledger, its lots must not ride in (an unknown side can
// hold phantom lots against a $0 balance — the Fix 1
// phantom — and carrying them into a now-known merged
// ledger would price a penalty on dollars that do not
// exist), and its first year must not pull the merged
// 5-year clock earlier. A $0 side's contributions are $0
// — and the plain contributions sum below is exact —
// because balance $0 ⟹ contributions $0 is maintained by a
// backstop call on every path that can leave a $0 balance,
// not assumed: init clamps contributions to the balance;
// every debit consumes contributions before lots/earnings
// (debitRothAccountLedger, in both the known and the
// unknown branch) and clearEmptyRothAccountLedger zeroes
// any composition left standing when a debit exhausts the
// balance (the post-decline case, where a negative-return
// year shrank the balance below the standing basis — basis
// deliberately survives declines, so only the exhaustion
// clears it); the top-up path calls
// clearEmptyRothAccountLedger on both IRA legs after its
// lot-step loop / residual block (C9 Build 2 fix 5 — Pass 6
// SHOULD-1: the lot step reduces the balance and the
// appended lot together but consumes NO other composition,
// so when it zeroes the balance the old lots stand until
// that call — the residual step alone could not cover it,
// because the residual never runs when the lot step already
// consumed the whole top-up, or enters shrink at $0 and
// early-returns), and its residual step consumes
// composition via
// shrinkRothAccountLedgerBalance (C9 Build 2 fix 3 —
// Pass 4 SHOULD-1: the residual IS reachable inside one
// settleRound — the top-up cap is on TOTAL Roth balance
// while the lot step covers only IRA lots, so a remainder
// the lots cannot cover reaches the IRA ledgers whenever
// the spending draw has already consumed most of the new
// lot — and before Fix 3 it touched `.balance` only, which
// zeroed ledgers while their contributions stood), which
// then calls clearEmptyRothAccountLedger whenever the
// balance reaches $0 (C9 Build 2 fix 4 — Pass 5 SHOULD-1:
// the take alone cannot clear a post-decline ledger whose
// balance sits below its standing basis, so the backstop
// zeroes whatever the take could not consume), including on
// its take-$0 early return (fix 5); and
// year-end growth clears composition when a return zeroes
// a balance (−100% prices a wipeout; the schema allows
// −100 at the save boundary). The one composition the
// guarantee does NOT cover is lots on an UNKNOWN ledger:
// the unknown branch never consumes lots (the Fix 1
// phantom, inert — `known` is never recomputed from the
// balance mid-march), which is why the $0 side's lots are
// dropped at the merge rather than trusted.
function mergeRothOwnerLedgers(
  a: RothOwnerLedger,
  b: RothOwnerLedger,
): RothOwnerLedger {
  const mergeAccount = (
    x: RothAccountLedger,
    y: RothAccountLedger,
  ): RothAccountLedger => {
    // A $0 side contributes nothing: it cannot poison
    // `known`, its lots are dropped, and its first year is
    // ignored. (A guard on `known` alone would be worse
    // than the poison — it would let a $0 side's phantom
    // lots price a penalty on nonexistent dollars — so the
    // lot drop rides with the guard, never without it.)
    const xEmpty = x.balance <= 0;
    const yEmpty = y.balance <= 0;
    const firstYear = xEmpty
      ? yEmpty
        ? null
        : y.firstYear
      : yEmpty
        ? x.firstYear
        : x.firstYear == null
          ? y.firstYear
          : y.firstYear == null
            ? x.firstYear
            : Math.min(x.firstYear, y.firstYear);
    // The BALANCE carries full precision — exactly like the
    // scalar rothBal it replaces. Rounding it here (r2) while
    // the scalar path stays unrounded drifts the committed
    // balance by sub-cents per merge, and the drift crosses a
    // half-cent boundary on conversion-heavy marches (the
    // gate caught it: Fill-12% rothEnd −1¢ from year 10).
    // Composition (contributions, lots) stays r2'd — the
    // sub-cent slop flows into the residual earnings by
    // construction, so rounding it is harmless.
    return {
      balance: x.balance + y.balance,
      contributions: r2(x.contributions + y.contributions),
      lots: [
        ...(xEmpty ? [] : x.lots),
        ...(yEmpty ? [] : y.lots),
      ]
        .map((l) => ({ ...l }))
        .sort((m, n) => m.year - n.year),
      firstYear,
      known: (x.known || xEmpty) && (y.known || yEmpty),
    };
  };
  return {
    ira: mergeAccount(a.ira, b.ira),
    employer: mergeAccount(a.employer, b.employer),
  };
}

// Rollover of a designated Roth account into a Roth IRA:
// the employer ledger merges into the IRA ledger under the
// rollover clock rule (see the header note): the designated
// Roth account's own first year does NOT carry over — the
// merged IRA clock is the earlier of the IRA's own first
// year and the rollover year, or the rollover year when no
// IRA clock exists yet. Conversion lots keep their own
// years (each lot's 5-year recapture period is per lot and
// is not re-dated by the rollover).
export function mergeRothLedgersForRollover(
  ira: RothAccountLedger,
  employer: RothAccountLedger,
  rolloverYear: number,
): RothAccountLedger {
  // A $0 side contributes nothing (C9 Build 2 NICEs fix —
  // the Fix 2 survivor-merge guard shape, applied to the
  // rollover helper, which had the same hole: no balance
  // check): it cannot poison `known`, its lots are dropped
  // (an unknown side can hold phantom lots against a $0
  // balance — the Fix 1 phantom), and its first year is
  // ignored. The employer's first year never carries over
  // anyway (the rollover clock rule below), so the ignore
  // bites on the IRA side: a $0 IRA's first year must not
  // pull the merged clock earlier than the rollover year.
  const iraEmpty = ira.balance <= 0;
  const employerEmpty = employer.balance <= 0;
  const firstYear = iraEmpty
    ? rolloverYear
    : ira.firstYear == null
      ? rolloverYear
      : Math.min(ira.firstYear, rolloverYear);
  // Balance at full precision (see mergeRothOwnerLedgers
  // above): rounding it would drift the merged balance by
  // sub-cents against the scalar path. Composition stays r2'd.
  return {
    balance: ira.balance + employer.balance,
    contributions: r2(ira.contributions + employer.contributions),
    lots: [
      ...(iraEmpty ? [] : ira.lots),
      ...(employerEmpty ? [] : employer.lots),
    ]
      .map((l) => ({ ...l }))
      .sort((m, n) => m.year - n.year),
    firstYear,
    known: (ira.known || iraEmpty) && (employer.known || employerEmpty),
  };
}

export type RothPlanInputs = {
  startYear: number;
  birthYearPrimary: number;
  birthYearSpouse: number | null;
  filingStatus: FilingStatus;
  endAgePrimary: number;
  pretaxStart: number;
  // Per-spouse pre-tax (Part 1): the spouse's own pre-tax
  // balance, priced on HER OWN RMD clock (her birth year, the
  // Uniform Lifetime Table) while both spouses are alive.
  // Conversions draw the primary's balance first, then hers.
  // Optional so every pre-existing constructor (fixtures,
  // optimizer candidates built by spreading a plan) keeps its
  // meaning: absent = $0, exactly the old single-balance plan.
  pretaxSpouseStart?: number;
  // RULE-OF-55-ELIGIBLE PRE-TAX (Engine Review C9, Build 1):
  // per owner, the portion of that owner's pre-tax balance held
  // in an employer plan from which the owner separated from
  // service in or after the year they turn 55 — the dollars a
  // pre-59½ distribution from that plan shelters from the
  // §72(t) 10% early-withdrawal penalty. Dollars, like
  // pretaxStart. Optional so every pre-existing constructor
  // keeps its meaning: absent / null = NOT ESTABLISHED — the
  // engine prices the plan exactly as before ($0 penalty on
  // pre-59½ pre-tax spending draws) and the year's
  // earlyWithdrawalEligibilityUnknown flag says the $0 is
  // unknown, not computed. An entered 0 is a real answer
  // (none of this owner's pre-tax is in an eligible plan) and
  // prices the penalty on the whole ineligible share. The
  // complement (IRA + ineligible-employer-plan money) is
  // COMPUTED — owner balance minus eligible balance — never
  // entered, so no two entered numbers can disagree about the
  // split. NEVER inferred: not from the Net Worth "401(k)"
  // account label (display only), not from employer401kCents
  // (a work-years contribution flow, not a balance), not from
  // retirement age (retiring at 55 does not prove separation
  // from THAT employer's plan, and the money may be an IRA
  // rollover). Clamped at pricing to [0, owner's balance].
  // SEPARATION AGE (whole years; null = not established): the
  // age the owner separated from the plan the eligible balance
  // sits in — the audit trail for the balance. It GATES the
  // shelter: a separation age under 55 never shelters (the
  // separation does not qualify under the rule), and a
  // separation age of 55+ shelters only from that age on (a
  // distribution before the owner separates is not a
  // separation distribution). A null separation age leaves
  // the entered balance to shelter at face value. Other
  // §72(t) exceptions are NOT modeled: only the Rule of 55
  // shelters a pre-59½ pre-tax spending draw in this build.
  pretax401kEligiblePrimary?: number | null;
  pretax401kEligibleSpouse?: number | null;
  separationAgePrimary?: number | null;
  separationAgeSpouse?: number | null;
  // Survivor scenario (Part 2): when enabled with a death year,
  // the plan reprices from that year — MFJ in the death year
  // itself (each spouse's own RMD still taken that year, the
  // deceased's included, exactly as if they had lived it),
  // Single from the next year, the survivor keeping the larger
  // Social Security benefit and inheriting the remaining
  // combined pre-tax balance on the survivor's own RMD clock
  // (Uniform) from that next year.
  survivorEnabled?: boolean;
  survivorWho?: "primary" | "spouse"; // who dies
  survivorDeathYear?: number | null; // calendar year of death
  // OPT-IN ENHANCED SURVIVOR MODE (Engine Review 5, E5-S1):
  // the survivor's claiming age for the survivor benefit, in
  // whole years. Absent / null = the SIMPLIFIED mode: the
  // survivor keeps the larger of the two entered benefits at
  // its claim-age amount, with no survivor claiming-age
  // reduction, no 82.5%-of-PIA floor, and no benefit before
  // the deceased's would-be claim age (see the note on the
  // simplified rule at the year loop's SS step and the
  // survivorBenefitAnnualEnhanced helper below). When set,
  // survivor years price the survivor benefit under the SSA
  // rules instead: the survivor FRA table (taxLaw's
  // survivorFraMonths — NOT the retirement FRA), the 28.5%
  // maximum reduction spread from age 60 (survivorReduction
  // Factor), the widow(er)'s limit (greater of the deceased's
  // reduced benefit and 82.5% of the deceased's PIA, when the
  // deceased claimed early), delayed credits accrued to the
  // month of death when the deceased died before claiming,
  // and eligibility from age 60. The survivor still receives
  // only the LARGER of their own benefit and the survivor
  // benefit — never both — and claim-one-then-switch
  // optimization is NOT modeled (the year's max is the
  // optimistic envelope of the two). Never auto-assigned:
  // no input, no enhanced mode, and no claiming age is ever
  // invented for a survivor. Inert without a survivor
  // scenario (survivorEnabled + survivorDeathYear).
  survivorClaimAge?: number | null;
  // FIRST-RMD DEFERRAL ELECTION (Engine Review 5, E5-S2):
  // per-person opt-in to defer the FIRST required minimum
  // distribution to the required beginning date — April 1 of
  // the year following the year the owner reaches their RMD
  // age (SECURE 2.0 / Pub. 590-B). Absent / false = the
  // first RMD is taken in its year, exactly as before, and
  // every figure is bit-identical. When true, that person's
  // first RMD year prices $0 of RMD and the computed amount
  // is carried as pending; the following year prices the
  // pending amount PLUS that year's normal RMD (computed on
  // the Dec 31 balance of the first RMD year, which still
  // holds the deferred dollars), so two RMDs land in one
  // tax year. The deferred amount is priced as income and
  // cash only in the year actually paid (never twice, never
  // as a spending withdrawal on top of the RMD cash). A
  // person who dies in their first RMD year does NOT defer:
  // the deferred amount is owed, so it is taken in the
  // death year instead. Eligibility follows
  // rmdAgeForBirthYear, and "first RMD year" means the year
  // the owner attains the RMD age (the first year a positive
  // RMD is payable — ceil of the RMD age, so 70.5 is first
  // payable at 71). A $0-balance attainment year still
  // counts as the first RMD year (it defers $0), so a later
  // positive-balance year cannot defer — the march, the
  // roll, and the single-year pricer all read it this way
  // (see settleFirstRmdDeferral's rmdAgeReached).
  firstRmdDeferralPrimary?: boolean;
  firstRmdDeferralSpouse?: boolean;
  // FIRST-RMD DEFERRAL CARRY-IN (E5-S2, cross-engine): a
  // first RMD already deferred by an earlier engine — the
  // work-years roll hands the march the amount it deferred
  // in its last work year, in dollars — owed in the march's
  // FIRST simulated year. Absent / 0 = nothing owed, and
  // the march prices as before. A positive carry also marks
  // that person's first RMD as already past (see
  // firstRmdAlreadyPriced* below): the march's first
  // computed RMD is then the SECOND RMD year, so the
  // election cannot defer it a second time.
  firstRmdDeferredCarryPrimary?: number;
  firstRmdDeferredCarrySpouse?: number;
  // FIRST-RMD ALREADY PRICED (E5-S2, cross-engine): true
  // when an earlier engine already priced a positive RMD
  // for that person — the work-years roll sets it when its
  // years took (or deferred) a first RMD — so the march
  // does not treat its first computed RMD as a first RMD
  // year and the election cannot defer an RMD whose first
  // year already passed. Absent / false = no earlier RMD,
  // and the march's own first computed RMD is the first.
  firstRmdAlreadyPricedPrimary?: boolean;
  firstRmdAlreadyPricedSpouse?: boolean;
  rothStart: number;
  // ROTH IRA vs DESIGNATED ROTH SPLIT (Engine Review C9,
  // Build 2 — W3): the household's Roth balance split
  // between a Roth IRA and a designated Roth employer plan
  // (401(k) / 403(b) / 457(b)). Dollars, like rothStart.
  // Optional so every pre-existing constructor keeps its
  // meaning: absent = the whole pool is a Roth IRA
  // (rothIraStart ?? rothStart, employer $0). When only the
  // employer share is entered, the IRA share is the pool
  // less the employer share. The two accounts carry
  // SEPARATE ledgers (see the header note): each has its
  // own 5-taxable-year clock, and a rollover merges the
  // employer ledger into the IRA ledger under the rollover
  // clock rule — never by taking the earlier of the two
  // start dates.
  rothIraStart?: number | null;
  rothEmployerStart?: number | null;
  // The SPOUSE's share of each account (dollars). Optional:
  // absent = $0 — the primary holds the whole account. The
  // primary's share is the account total less the spouse's
  // share, floored at $0. The record layer carries no
  // per-owner Roth split (its single rothCents follows the
  // snapshot), so a saved plan always lands the split on
  // the primary; per-owner splits are engine / adapter
  // inputs for direct callers.
  rothIraStartSpouse?: number | null;
  rothEmployerStartSpouse?: number | null;
  // ROTH CONTRIBUTION BASIS (Engine Review C9, Build 2 —
  // W3): per owner, the regular contributions still sitting
  // in that owner's Roth accounts — the first ordering
  // tier (Pub. 590-B ordering rule 1). Dollars. Optional:
  // absent / null = NOT ESTABLISHED — the engine prices
  // the plan exactly as before ($0 income, $0 penalty on
  // Roth draws) and the year's rothBasisUnknown flag says
  // the $0 is unknown, not computed. An entered 0 is a
  // real answer (none of this owner's Roth is contribution
  // basis). The one entered basis per owner splits across
  // the owner's two accounts in proportion to their
  // starting balances (see splitRothBasisAcrossAccounts);
  // it is clamped to the owner's balance, never larger.
  // NEVER defaulted to the full balance.
  rothContributionBasisPrimary?: number | null;
  rothContributionBasisSpouse?: number | null;
  // PER-ACCOUNT CONTRIBUTION BASIS (Engine Review core
  // 2026-11-21, Build 1 fix round 2 — SHOULD-C2-2): the
  // same entered basis, split per account (Roth IRA /
  // designated Roth employer plan) instead of per owner.
  // When BOTH per-account values for an owner are defined
  // (each may still be null = unentered), they override the
  // balance-proportional split of the owner's total above:
  // the march debits the IRA account first, then the
  // employer plan, so after an IRA-first draw the remaining
  // basis sits in the employer account only — re-splitting
  // the remaining TOTAL by current balances would resurrect
  // basis in the IRA (or lose employer basis). Only the
  // dynamic roll-forward passes these (it carries the split
  // in state and publishes it on RothYearDetail); every
  // other caller leaves them absent and the split path is
  // bit-identical to before.
  rothContributionBasisIraPrimary?: number | null;
  rothContributionBasisEmployerPrimary?: number | null;
  rothContributionBasisIraSpouse?: number | null;
  rothContributionBasisEmployerSpouse?: number | null;
  // ROTH CONVERSION LOTS (Engine Review C9, Build 2 — W3):
  // per owner, the prior conversions / rollovers still
  // sitting in the Roth IRA — one lot per conversion year,
  // FIFO (Pub. 590-B ordering rule 2). Dollars. Optional:
  // absent / null = NOT ESTABLISHED — see the basis note
  // above. An entered empty list is a real answer (no
  // prior conversions). The taxable portion is what the
  // §72(t) 5-year penalty keys on; the nontaxable portion
  // is basis converted (penalty-free on withdrawal).
  // Conversions the march itself makes append a lot
  // automatically (amount reaching Roth after withholding,
  // all taxable) — entered lots are the OPENING lots only.
  rothConversionLotsPrimary?: RothConversionLotInput[] | null;
  rothConversionLotsSpouse?: RothConversionLotInput[] | null;
  // FIRST ROTH YEAR (Engine Review C9, Build 2 — W3): per
  // owner, the first taxable year for which a contribution
  // was made to any Roth IRA of the owner — the start of
  // the qualified-distribution 5-taxable-year period
  // (§408A(d)(2)). Optional: absent / null = NOT
  // ESTABLISHED — earnings reached by a draw then price
  // as ordinary income (the non-qualified direction) with
  // the unknown flag set, never as a silent $0.
  firstRothYearPrimary?: number | null;
  firstRothYearSpouse?: number | null;
  // FIRST DESIGNATED ROTH YEAR (Engine Review C9, Build 2
  // — W3): per owner, the first taxable year of designated
  // Roth contributions to the employer plan — the start of
  // that plan's own 5-taxable-year period of participation
  // (§402A(d)(2)). Optional, same unknown rule as the Roth
  // IRA clock above. It governs ONLY the employer ledger's
  // earnings; it never carries into a Roth IRA on rollover
  // (see the rollover clock rule in the header note).
  firstDesignatedRothYearPrimary?: number | null;
  firstDesignatedRothYearSpouse?: number | null;
  taxableStart: number;
  hsaStart: number;
  // HSA OWNER (core engine review 2026-11-21, S-4): whose
  // HSA the single pooled hsaStart balance is. The balance
  // stays one pool (no per-owner split); the owner names
  // only the age the §223(f)(4) 20% additional-tax gate
  // reads when the last-resort HSA leg pays tax. Optional:
  // absent / null = NOT ESTABLISHED — the gate keeps the
  // legacy convention exactly (the primary's age while
  // both spouses are alive, the survivor's once the
  // balances combine), bit-identical to before this field
  // existed. "spouse" gates on the spouse's age while both
  // spouses are alive (falling back to the primary's age
  // when no spouse birth year is entered, so the gate
  // never reads an invented age); "primary" gates on the
  // primary's. Once the survivor combination has happened
  // the survivor owns the combined pool whichever spouse
  // held it before (a deceased spouse's HSA passes to the
  // survivor beneficiary), so survivor years always gate
  // on the survivor's age. NEVER inferred: not from the
  // snapshot bucket, not from either spouse's age.
  hsaOwner?: "primary" | "spouse" | null;
  taxableBasisPct: number; // % of the taxable balance that is cost basis
  // True when the plan's basis % is BLANK (not entered): the
  // record layer maps blank to 100 (no modeled gains on draws),
  // and gain harvesting is INERT — there is no basis to step up,
  // so the harvest is $0 in every year and the plan prices
  // bit-identically to harvesting off. Absent / false = an
  // entered basis %.
  // BASIS-DRIFT: an entered % is the STARTING share only. The
  // simulation carries the taxable account's basis in DOLLARS
  // (see the basis ledger in simulateRothPlan): the dollars
  // never grow with returns, every outflow from Taxable leaves
  // pro-rata at the ratio then in force, after-tax inflows
  // raise the dollars one-for-one, and harvesting steps them
  // up — so later years price draws at the drifted ratio, not
  // the starting %. A BLANK basis keeps the pre-drift pricing
  // exactly: this flag selects that legacy code path, and
  // every figure on it is bit-identical to before.
  // Optional so every pre-existing constructor keeps its
  // meaning (an explicit pct is a modeled basis).
  taxableBasisBlank?: boolean;
  // TAXABLE BASIS, EXACT DOLLARS (Engine Review core
  // 2026-11-21, Build 1 fix round — SHOULD-C2): the taxable
  // pool's starting basis in dollars, used by the dynamic
  // roll-forward to resume from a committed year's exact
  // year-end basis. Present (and the basis not blank) WINS
  // over taxableBasisPct at the ledger's start — the same
  // lossy-round-trip defect as the tier ledger above: the
  // pct is clamped to 100 at construction, so an underwater
  // pool — basis above balance, reachable on a
  // negative-return year (the flex shape's −10% run carries
  // 109.2% in 2030) — would lose basis at every re-anchor
  // (the 2031 re-anchor haircut $96,145.26, pricing $630.64
  // of extra tax and $82,484.86 of extra consumed basis).
  // Null / absent = the percentage path exactly. Floored at
  // $0 at the start (the ledger invariant: basis ≥ 0, and it
  // may pass the balance).
  taxableBasisStartDollars?: number | null;
  // BASIS TIERS (optional): the taxable pool split into lots,
  // each a share of the pool (taxable + cash, as the pool is
  // priced) carrying its own starting basis %. When present
  // (and the basis is not blank) the tiers REPLACE
  // taxableBasisPct as the pool's basis source: the drift
  // ledger runs per tier, every tier grows at the plan's
  // expected return, and every gain-realizing sale from
  // Taxable consumes tiers highest-basis-ratio first (the
  // ratio re-evaluated per sale; within a tier the sale is
  // pro-rata, exactly the single-pool drift rule). Inflows
  // land at 100% basis; the gain harvest sells from the
  // lowest-ratio tier and its rebuy steps that tier up.
  // Absent / null / empty = the single pool at
  // taxableBasisPct, bit-identical to before. Shares are
  // proportions: writer-validated to sum to 100, and the
  // engine normalizes defensively so a direct construction
  // whose shares sum to something else still splits the
  // whole pool.
  taxableTiers?: TaxableTier[] | null;
  // TAXABLE TIER LEDGER, EXACT DOLLARS (Engine Review core
  // 2026-11-21, Build 1 — dynamic re-anchor state): the
  // march's tier ledger as dollar balances + basis, used by
  // the dynamic roll-forward to resume from a committed
  // year's exact year-end ledger. Present and non-empty WINS
  // over taxableTiers (the percentage round-trip is lossy:
  // construction clamps basisPct to 100, so an underwater
  // tier — basis above balance, reachable on a negative-
  // return year — would lose basis at every re-anchor).
  // Null / absent / empty = the percentage path exactly.
  taxableTierLedger?: TierLedgerSnapshotEntry[] | null;
  // TAXABLE YIELDS (optional): the taxable pool's annual
  // dividend and interest yields, each a % of the year's
  // STARTING taxable balance (the balance the year opens with,
  // after any gift outflow). Each priced year the dividend
  // yield × the balance is dividend income, SPLIT between the
  // stacks by taxableDividendQualifiedPct below (the qualified
  // share on the gains stack, the rest on the ordinary stack),
  // and the interest yield × the balance is
  // interest income on the ordinary stack (see priceYear);
  // both are mandatory income for the year — they sit in the
  // fill base, so conversions, capped draws, and the gain
  // harvest all shrink around them, and a year whose yield
  // alone breaches the ACA cliff honestly loses the credit.
  // The yields are COMPONENTS of expectedReturnPct, never
  // income on top of it: the balance still grows at the full
  // expected return, and the yield cash is treated as
  // reinvested — it adds to the taxable basis dollar-for-dollar
  // (the tiers ledger's inflow tier at 100% basis; the
  // single-pool drift ledger outright), clamped by the
  // ledger's standing 0 ≤ basis ≤ balance invariant when the
  // yields outrun the return (see the yields-exceed-return
  // fixture). Absent / null / 0 ON THE ENGINE INPUTS = no
  // yield modeled. A blank yield FIELD on the saved plan no
  // longer arrives here as null when the household's stored
  // tax-return actuals imply a yield for it: planInputsFromSaved
  // resolves a blank field to the implied estimate before the
  // inputs are built (contract v136, audit MUST M-1), so a
  // null reaching this engine means no estimate exists for
  // that line (no stored actual) — never merely "not entered".
  taxableDividendYieldPct?: number | null;
  taxableInterestYieldPct?: number | null;
  // QUALIFIED SHARE OF THE DIVIDEND YIELD (optional; contract
  // v138, audit SHOULD S-1): the % of each year's dividend
  // yield income priced as QUALIFIED dividends (gains stack);
  // the remainder prices as non-qualified dividends
  // (priceYear's ordinaryDividends, ordinary stack). Before
  // this build the march priced 100% of the yield as
  // qualified, understating federal tax for any household
  // whose distributions are only partly qualified. Absent /
  // null = 100% qualified (the prior behaviour, bit-identical),
  // which is also what a plan with no stored tax-return
  // actuals resolves to: planInputsFromSaved threads the
  // share the household's stored return implies (line 3a ÷
  // line 3b — qualifiedDividendSharePctFromTaxReturn in
  // taxReturnCore.ts) as this field's value. There is no
  // user-facing input for it in this build; the value is
  // clamped to 0–100 where the march reads it.
  taxableDividendQualifiedPct?: number | null;
  // SPEND-FROM-CASH (optional): the % of each year's spending
  // need that is paid from the taxable pool's CASH portion
  // first — before the year's draw order runs — plus the
  // starting size of that cash sleeve, in dollars.
  // · spendFromCashPct: absent / null = blank = OFF, and the
  //   plan prices bit-identically to before this build. 0 is
  //   also off in effect (a $0 cash share every year). When
  //   set, each priced year's cash-paid share is
  //   min(pct% × the year's spending need, the year's spending
  //   deficit after cash income, the sleeve remaining, the
  //   pool balance available). Cash carries no income, no
  //   gains, and no MAGI: the share is a pool debit that
  //   realizes nothing and simply reduces the draw the year's
  //   settlement must fund — conversions and capped draws then
  //   settle against the reduced draw exactly as they settle
  //   today (the cliff settlement included, so a capped year
  //   still lands MAGI on the cliff).
  // · spendFromCashSleeveStart: the sleeve's starting dollars
  //   — the snapshot Cash bucket portion of the combined
  //   taxable pool, threaded server-side the way the snapshot
  //   balances themselves are threaded (see
  //   spendFromCashSleeveCents on the saved shape in
  //   rothOptimizer.ts); it is NOT a saved user field. Absent
  //   = $0: a compute base that passes an explicit taxable
  //   balance with no snapshot context prices with no cash
  //   sleeve, identical to blank.
  // THE SLEEVE INVARIANT (the invariant this build defines):
  // 0 ≤ sleeve ≤ the taxable pool balance at every step. In
  // the single pool the sleeve is a pure sub-ledger: it
  // never grows (growth, inflows, surplus sweeps and
  // reinvested yield never replenish it — once empty it
  // stays empty) and it only shrinks. In tiers mode the
  // sleeve IS the 100%-basis cash tier's balance, so it
  // moves exactly as that tier moves under the tiers
  // model's own rules (including the growth and inflow
  // allocations every tier receives) — the two ledgers
  // agree to the cent by construction. A cash-spending
  // debit shrinks
  // it dollar-for-dollar; ANY other pool debit (a tax sale, a
  // non-cash taxable spending draw, an unpaid-tax debit, a
  // settlement / harvest delta payment, a gift outflow)
  // shrinks it by the cash that debit took — in tiers mode,
  // the amount taken from the 100%-basis cash tier under the
  // existing highest-basis-first sale order (so the sleeve
  // and the tier ledger agree to the cent, and with tiers
  // present the sleeve IS that tier's balance — a tier list
  // with no 100%-basis tier has no cash sleeve); in the
  // single pool, which defines no sale order of its own, a
  // debit is attributed to the pool's non-cash portion
  // first, so the sleeve shrinks only by the part of a
  // debit that exceeds the non-cash remainder. Cash is
  // 100% basis: in the single pool a
  // cash-spending debit removes basis dollars dollar-for-
  // dollar (the zero-gain treatment) while the rest of the
  // year's draws keep the pool's normal pro-rata basis
  // behaviour. Tax payments are unchanged — they consume the
  // pool / tiers highest-basis-first per the existing order,
  // so they can also drain the sleeve. Yields are unchanged:
  // still charged on the year's starting taxable balance.
  spendFromCashPct?: number | null;
  spendFromCashSleeveStart?: number;
  // Flexible spending (guardrail): a year's spending need is
  // cut when the PRIOR simulated year's applied return was
  // negative (see flexSpendingNeed).
  // · flexCutPct: absent / null = blank = OFF, and the plan
  //   prices bit-identically to a plan without the fields. 0
  //   is also off in effect. When set, a triggered year's
  //   need is its base need reduced by this percent.
  // · flexFloorPct: the floor — a triggered year's need never
  //   falls below this percent of its base need. Absent /
  //   null reads as 80 inside a triggered cut; the floor
  //   alone never turns anything on.
  flexCutPct?: number | null;
  flexFloorPct?: number | null;
  // FLEXIBLE-SPENDING PRIOR-YEAR RETURN (Engine Review core
  // 2026-11-21, Build 1 fix round — SHOULD-C2): the applied
  // return of the year BEFORE this march starts, seeding the
  // march's priorYearReturnPct instead of null. The dynamic
  // roll-forward carries it (the uninterrupted march updates
  // it every year from the applied return); a fresh march
  // with it absent prices exactly as before (null = no prior
  // simulated year, never cut).
  priorYearReturnPctStart?: number | null;
  annualSpending: number;
  retirementAge: number;
  expectedReturnPct: number; // real, blended — from the Retirement calc
  ssPrimaryAnnual: number;
  ssPrimaryStartAge: number | null;
  // Declared "No benefit" state for either person's Social
  // Security field (generic, symmetric). Three states per field:
  // amount entered, blank (not entered yet), and declared no
  // benefit (a finished answer). When true the engine input is
  // $0 regardless of any stored amount — declared prices EXACTLY
  // like an entered $0 on every path. Absent / false = not
  // declared, exactly the pre-existing behavior.
  ssPrimaryNoBenefit?: boolean;
  ssSpouseAnnual: number;
  ssSpouseStartAge: number | null;
  ssSpouseNoBenefit?: boolean;
  otherOrdinaryAnnual: number;
  taxExemptInterestAnnual: number;
  convertedAlreadyThisYear: number;
  // PENDING EDUCATION-REFUND DEPOSIT (Engine Review core
  // 2026-11-21, Build 1 fix round — SHOULD-C1): a refundable
  // education credit from the year BEFORE this march starts,
  // deposited into the taxable pool at the start of this
  // march's first year (at 100% basis, exactly like the
  // march's own start-of-year deposit of the prior year's
  // refund). The dynamic roll-forward carries it (the
  // uninterrupted march pends each year's refund for the
  // next); a fresh march with it absent starts at $0, as
  // before.
  pendingEduRefundStart?: number | null;
  windowStartAge: number;
  windowStopAge: number;
  payTaxFrom: "taxable" | "conversion";
  protectMinTaxable: number;
  // The order the buckets fund spending in, after the year's
  // forced RMD (see the draw-order section above).
  drawOrder: DrawOrder;
  // Draw-order switch: from the year the primary reaches
  // drawOrderSwitchAge, spending draws use drawOrderAfter
  // instead of drawOrder. Optional so every pre-existing
  // constructor keeps its meaning: if EITHER field is absent /
  // null the switch is inert — drawOrder applies at every age
  // and the plan prices bit-identically to before.
  drawOrderSwitchAge?: number | null;
  drawOrderAfter?: DrawOrder | null;
  spouseSoleBeneficiary: boolean;
  // The SECOND beneficiary fact (round-3 fix): the primary is
  // the sole beneficiary of the SPOUSE's pre-tax accounts.
  // A SEPARATE fact from spouseSoleBeneficiary above (which
  // says the spouse is the PRIMARY's sole beneficiary and
  // selects only the PRIMARY's RMD table). This fact alone
  // selects the SPOUSE's RMD table: true → her RMD runs
  // through rmdForYear with the roles swapped (the Joint and
  // Last Survivor Table when the primary is more than 10
  // years younger). Absent / null / false = NOT established
  // → her RMD prices on the Uniform Lifetime Table, exactly
  // as every record priced before this field existed (the
  // conservative direction: Uniform gives the larger RMD;
  // assuming reciprocity when it does not hold would
  // understate her RMD and overstate the ACA credit).
  primarySoleBeneficiaryOfSpouse?: boolean | null;
  acaHouseholdSize: number;
  // The household schedule (see the ACA household schedule
  // note above): the steps away from acaHouseholdSize over
  // time. Null = no steps — the initial size governs every
  // year, exactly the pre-schedule behavior of a record with
  // no step-down year.
  acaHouseholdSchedule: AcaHouseholdStep[] | null;
  acaBenchmarkCouple: number | null;
  acaBenchmarkSingle: number | null;
  // Family benchmark (household of 3 or more). Optional so
  // every pre-existing constructor keeps its meaning: absent /
  // null = blank = a household-3+ year falls back to the
  // benchmark that priced it before this field existed (the
  // couple figure in the both-on-the-marketplace family years),
  // bit-identical to before.
  acaBenchmarkFamily?: number | null;
  // The age the SPOUSE leaves the marketplace for Medicare.
  // Her ACA pricing runs while spouseAge < acaSpouseEndAge,
  // and her Medicare / IRMAA premium count starts at that
  // same age (the primary's own 65 is untouched). Optional so
  // every pre-existing constructor keeps its meaning: absent /
  // null = 65, which prices bit-identically to before this
  // field existed. An end age above 65 prices her as a solo
  // marketplace member in the extended years (one-spouse
  // benchmark, household size and cliff exactly as in the
  // existing solo years); below 65 her pricing stops early
  // and her premium count starts early, symmetrically.
  acaSpouseEndAge?: number | null;
  // ACA PREMIUM RECONCILIATION (fresh-round finding 1, contract
  // v135): the annual NET ACA premium already inside
  // annualSpending — the premium the household's spending
  // figure was built with, net of the premium credit that
  // figure implicitly assumes. annualSpending is thereby
  // SEPARATED into non-healthcare spending (annualSpending −
  // this amount) plus this embedded premium. In each
  // ACA-active year with a benchmark, the march funds the
  // year's ACTUAL net premium instead of the embedded one:
  // the year's effective spending need is its (flex-adjusted)
  // base need − embedded + (that year's benchmark − that
  // year's priced credit), reconciled INSIDE the settlement —
  // the credit is a settlement feedback, iterated to a fixed
  // point alongside the gains / pre-tax feedback, because the
  // credit depends on the year's MAGI and the MAGI depends on
  // the draws the spending need drives (see settleYear). A
  // year whose priced credit falls (an over-cliff year: credit
  // $0) therefore funds MORE spending — the full benchmark
  // premium — and a year whose credit rises funds less,
  // instead of every year funding the embedded premium
  // regardless of the credit the march itself prices. Years
  // with nobody on the marketplace, no benchmark entered, or
  // no spending need price exactly as before. Optional so
  // every pre-existing constructor keeps its meaning: absent /
  // null = no embedded premium is separated out, the march
  // funds annualSpending verbatim in every year, bit-identical
  // to before. The saved-plan path derives the amount from the
  // plan's own first ACA year (see acaEmbeddedNetPremiumFor);
  // it is a property of the spending figure, never of a
  // strategy, so every candidate prices against the same
  // embedded premium.
  acaEmbeddedNetPremium?: number | null;
  // HEALTH PREMIUM TERM (build v208): the household's health
  // insurance premiums as ENTERED annual amounts (today's
  // dollars, like the plan's other annual amounts) — the fix
  // for the gap the 2026-11-03 engine check established: the
  // march tracked the ACA premium credit but, outside the
  // v135 embedded-premium swap, never charged a premium, and
  // it never charged the Medicare BASE premiums (Part B
  // standard + Part D base) at all — only the IRMAA surcharge
  // above them. When ANY of the three fields below is entered
  // (non-null), the term is ACTIVE: annualSpending is read as
  // spending EXCLUDING health premiums, the v135 embedded
  // reconciliation does not engage, and each retired year
  // (age >= retirementAge; $0 before it — a working year with
  // employer coverage charges no premium, the December
  // reference case's rule) funds its ACTUAL health premium
  // on top of its spending need:
  // · Marketplace years: the year's gross premium is
  //   healthPremiumAcaHousehold when BOTH spouses are on the
  //   marketplace, healthPremiumAcaSingle when exactly one
  //   is; a null applicable field falls back to the year's
  //   benchmark (the plan's standing proxy for the enrolled
  //   premium). The funded amount is the NET premium — gross
  //   less the year's priced premium credit, the credit
  //   capped at the gross premium (Form 8962's enrollment
  //   cap, applied here because the entered premium IS the
  //   enrollment premium) — iterated inside the settlement
  //   exactly like the v135 reconciliation's credit, because
  //   the credit depends on the year's MAGI and the MAGI on
  //   the draws the need drives.
  // · Medicare: healthPremiumMedicarePerPerson × the year's
  //   persons on Medicare (the same count the IRMAA
  //   surcharge charges on — the primary from 65, the spouse
  //   from her ACA end age). This is the BASE premium only;
  //   the IRMAA surcharge stays its own separate need, so no
  //   dollar is charged twice. Null = no base premium
  //   entered for Medicare years ($0 charged for that part).
  // The year's gross and net premiums ride the year row
  // (healthPremiumGross / healthPremiumNet), the funding
  // ledger carries the net as its own need, and the plan
  // score adds the lifetime GROSS premium beside the credit
  // it already subtracts (see netCostBreakdown), so the
  // score's net premium effect is the net premium itself.
  // That identity holds because the RETAINED credit is
  // capped at the same gross marketplace premium (R3-M2,
  // engines review round 3): acaCreditKept — the year
  // readout, the lifetime total, and the score's credit —
  // is the benchmark-based credit capped at the year's
  // entered marketplace premium, exactly the cap the
  // funding above and the single-year filing settlement
  // already applied, so no surface credits a benefit
  // beyond the premium paid. A plan that does not enter
  // the term has no enrollment premium to cap against and
  // keeps the benchmark-based credit exactly as before.
  // All three absent / null = the term never engages and
  // every year prices bit-identically to before (the v135
  // reconciliation exactly as it was).
  healthPremiumAcaHousehold?: number | null;
  healthPremiumAcaSingle?: number | null;
  healthPremiumMedicarePerPerson?: number | null;
  inflationPct: number;
  stateRatePct: number;
  // State of residence (T3 build). Optional so every
  // pre-existing constructor keeps its meaning: absent /
  // null / "other" = the flat stateRatePct above prices the
  // state tax, bit-identical to before; "WA" = Washington's
  // capital-gains excise (RCW 82.87) prices it instead, from
  // each year's own law row, and the flat rate is not used.
  residenceState?: "WA" | "other" | null;
  // Capital-loss carryforward ENTERING the plan (T4 build):
  // the household's banked capital losses from before the
  // plan's first year, short-term and long-term kept apart
  // (§1212(b) preserves character across years). Optional so
  // every pre-existing constructor keeps its meaning: absent
  // / 0 = no banked loss, the loss ledger never engages, and
  // the plan prices bit-identically to before. Amounts are
  // LOSSES stated as positive dollars. A carryforward is a
  // tax attribute, not a balance: it touches no bucket, no
  // basis figure, and no ending-wealth total — it only
  // nets against the plan years' realized gains and, while
  // a net loss remains, takes the §1211(b) allowance against
  // ordinary income year by year (see applyLossLedger).
  capitalLossCarryInSt?: number;
  capitalLossCarryInLt?: number;
  // Washington-attributable portions of the entering
  // carryforward (build v101, round-14 fix F4): of each
  // character's banked loss above, the part directly
  // attributable to losses from sales or exchanges allocated
  // to Washington under RCW 82.87.100. Each is a PORTION of
  // its character's total — the engine clamps it to that
  // total — stated as a positive loss amount like the totals
  // themselves. Optional so every pre-existing constructor
  // keeps its meaning: absent / 0 = no Washington-attributable
  // part, the Washington excise base stays at the year's
  // gross realized gains, and the plan prices bit-identically
  // to before this build. Only the part of the attributable
  // portion a year's gains actually absorb reduces that
  // year's Washington base (see applyLossLedger); the
  // remainder of the carryforward — non-Washington, exempt,
  // and pre-2022 portions the household does not mark
  // Washington — is added back under RCW 82.87.020(1)(c)–(e)
  // and never reduces it.
  capitalLossCarryInStWa?: number;
  capitalLossCarryInLtWa?: number;
  // Itemized deductions (T5 build): the household's annual
  // itemized components, in dollars, entered once for the
  // plan and priced in EVERY plan year (in today's dollars,
  // like the plan's other annual amounts — the same four
  // figures price each year; the year's own law row decides
  // the SALT cap and the standard side they must beat).
  // Components stay separate (see PriceYearInput): mortgage
  // interest, state and local taxes paid, charitable
  // contributions, and other itemized deductions. The
  // charitable figure is THE one charitable input: it is
  // also the donations figure a Washington year's RCW
  // 82.87.080 charitable deduction prices from. Optional so
  // every pre-existing constructor keeps its meaning: absent
  // / 0 on all four = no itemized inputs, the itemized total
  // is $0, the standard deduction wins every year, and the
  // plan prices bit-identically to before.
  itemizedMortgageInterest?: number;
  itemizedSaltPaid?: number;
  itemizedCharitable?: number;
  itemizedOther?: number;
  // Education expenses (T6 build): the household's entered
  // qualified education expenses — a list of per-student,
  // per-calendar-year entries (see EducationStudentYear),
  // priced by the shared §25A step in each entry's own
  // year and in no other. Optional so every pre-existing
  // constructor keeps its meaning: absent / null / empty
  // = no expenses entered anywhere, no credit prices in
  // any year, and the plan prices bit-identically to
  // before. Expenses are entered, never inferred — the
  // engine does not derive them from 529 balances, the
  // college window fields, or any other saved field.
  educationStudents?: EducationStudentYear[] | null;
  heirRatePct: number;
  // "Preserve pre-tax" reserve: a fixed NOMINAL dollar floor
  // (it does not inflate, like protectMinTaxable) that
  // CONVERSIONS may never cross — in every simulated year the
  // conversion is capped so the post-conversion COMBINED
  // pre-tax balance (primary + spouse) stays at or above the
  // floor. RMDs and spending draws are unaffected: the reserve
  // is not a lockbox, and growth above the floor stays
  // convertible in later years. Scoring prices the ending
  // pre-tax balance in two parts (see netCostBreakdown in
  // rothOptimizer.ts): the portion up to the floor at
  // preserveExitRatePct, any excess at heirRatePct.
  // Optional so every pre-existing constructor keeps its
  // meaning: absent / 0 = no reserve, and the plan prices
  // bit-identically to before; absent exit rate = heir rate.
  preservePretax?: number;
  preserveExitRatePct?: number;
  // FAFSA-reportable assets, in dollars — a DISPLAY-LAYER input
  // only: it gates whether the "college years" watch-out is
  // emitted (see the gate in simulateRothPlan) and affects no
  // priced figure, fill, or score. Absent / null = unknown, and
  // unknown NEVER suppresses the watch-out, so every
  // pre-existing constructor keeps the legacy behavior.
  fafsaReportableAssets?: number | null;
  // The household's college window, labeled by FALL year (a
  // Sep-2027 start = fall 2027; a 4-year span = falls
  // 2027–2030). A conversion in tax year Y feeds the FAFSA for
  // academic year Y+2, so the college watch-out fires for year
  // Y only when BOTH fields are set and from ≤ Y+2 ≤ through.
  // Absent / null on either = no college window = the watch-out
  // never fires, so every pre-existing constructor keeps
  // working unchanged.
  collegeFallFromYear?: number | null;
  collegeFallThroughYear?: number | null;
  // Earliest Social Security claiming age the Roth optimizer
  // may crown as its winner (62–70). An OPTIMIZER-LAYER input
  // only: simulateRothPlan never reads it — it constrains
  // winner selection in the joint claiming-age search (see
  // runJointOptimizer in rothOptimizer.ts), never a priced
  // figure, a fill, or a score. Absent / null = no floor, and
  // the search behaves exactly as before.
  claimAgeFloor?: number | null;
  // IRMAA LOOKBACK SEED (Build E): priced MAGIs for years
  // BEFORE the march's first year, each with the filing
  // status that year's return was filed under — in practice
  // the work years the work-years roll priced before the
  // quit age (rollWorkYears in workYears.ts builds this from
  // its own priced lines), whose rolled plan starts at the
  // quit age and therefore never marches through those years
  // itself. The march seeds its IRMAA lookback map with
  // these entries, so a premium year in the march's first
  // two years can read a real work-year lookback instead of
  // pricing $0. A year the march prices itself supersedes a
  // seed entry for the same calendar year (the march's own
  // record is written as the year settles). Optional so
  // every pre-existing constructor keeps its meaning: absent
  // / null / empty = no seed, and the march prices
  // bit-identically to before.
  irmaaLookbackSeed?: readonly IrmaaLookbackSeedEntry[] | null;
  // Gift what-if seams — set ONLY by the gift comparison model
  // (server/src/giftModel.ts), never by the saved plan, a
  // scenario, or any main Plan / Optimize / Compare / Work
  // years run. Absent = no seam, and the simulation is
  // bit-identical to before.
  // · giftOutflow: a one-time removal of appreciated shares
  //   from the Taxable bucket at the start of the year the
  //   primary reaches giftOutflowAge (the first simulated year
  //   at or past that age). The amount leaves the household —
  //   it is not spending, realizes no gain, and stops growing
  //   for the parents from that year onward.
  giftOutflowAge?: number | null;
  giftOutflowAmount?: number;
  // · giftOutflowBasis: the gifted parcel's OWN cost basis
  //   (dollars), set ONLY by the gift comparison model
  //   alongside giftOutflowAge / giftOutflowAmount. When
  //   present, the outflow removes that specific lot's basis
  //   from the basis ledger with the shares (specific-lot
  //   semantics) instead of a pro-rata share of the pool's
  //   basis. Absent = the legacy pro-rata removal, and the
  //   simulation is bit-identical to before.
  giftOutflowBasis?: number;
  // · saleGain: a one-time long-term capital gain injected
  //   into the gains stack of the year the primary reaches
  //   saleGainAge — the counterfactual "parents sell the
  //   gifted shares themselves" pricing. It flows through
  //   priceYear like any realized gain (bracket stacking,
  //   NIIT, ACA / IRMAA MAGI), and the fill solver sees it in
  //   the year's base, so it occupies the ceilings exactly as
  //   a realized gain does. The sale also moves the basis
  //   ledger (Round-7 Build 3, N-2): a real sale retires the
  //   sold shares' basis and replaces it with the proceeds'
  //   basis, so the ledger steps UP by the gain in the sale
  //   year — without that step-up a later draw would realize
  //   the same appreciation a second time.
  saleGainAge?: number | null;
  saleGainAmount?: number;
};

// FAFSA / SAI parent asset assessment: the formula converts
// parent assets into expected contribution at a top rate of
// 5.64% per year.
export const FAFSA_PARENT_ASSET_RATE = 0.0564;
// Benchmark full cost of attendance at a public university, in
// dollars. When 5.64% of a household's FAFSA-reportable assets
// alone reaches this benchmark, need-based aid cannot reach the
// household even at $0 income — the college-years watch-out is
// then arithmetically moot and is suppressed.
export const FAFSA_PUBLIC_COA_BENCHMARK = 40000;

// Effective Social Security amounts: a declared "No benefit"
// prices as $0 regardless of any stored amount.
export function effectiveSsPrimaryAnnual(inputs: RothPlanInputs): number {
  return inputs.ssPrimaryNoBenefit ? 0 : inputs.ssPrimaryAnnual;
}
export function effectiveSsSpouseAnnual(inputs: RothPlanInputs): number {
  return inputs.ssSpouseNoBenefit ? 0 : inputs.ssSpouseAnnual;
}

export type SurvivorSsMode = "simplified" | "enhanced";

/* ---------------- Survivor Social Security (Engine Review 5) ----
   TWO MODES, both pricing "the survivor keeps the LARGER of the
   two benefits, never the sum":
   · SIMPLIFIED (default — survivorClaimAge absent/null): the
     survivor keeps the larger of the two entered benefits at
     its claim-age amount, each side counted once its own claim
     age is reached (the deceased's side by the age they would
     have been). LIMITATIONS, verified against SSA rules
     (20 CFR §§404.335, 404.338, 404.409, 404.410; SSA
     Publication 05-10084) and quantified by the survivor-gap
     fixtures in taxFixtures.ts: (1) no survivor claiming-age
     reduction — a survivor aged 60–66 is paid the deceased's
     FULL benefit where SSA would pay 71.5%–99% (overstates by
     up to 28.5% for a young survivor); (2) no benefit before
     the deceased's would-be claim age — SSA allows a survivor
     benefit from age 60 (understates the gap years when the
     deceased dies unclaimed); (3) no 82.5%-of-PIA floor — when
     the deceased claimed early the survivor is paid the
     reduced benefit where SSA pays at least 82.5% of the PIA
     (understates); (4) no delayed credits to death — a
     deceased who delayed past FRA but died before claiming
     contributes only the un-scaled anchor (understates);
     (5) the death year pays BOTH benefits in full — SSA pays
     only through the month of death, plus a $255 one-time
     lump-sum death benefit that is not modeled (overstates
     the death year); (6) no remarriage and no claim-one-
     benefit-then-switch optimization (a survivor who claims
     the survivor benefit at 60 and switches to their own at
     70 is priced as the year's max instead — the optimistic
     envelope). Any household whose survivor is young, whose
     deceased claimed early, or who died before claiming
     should treat the simplified survivor years as an
     approximation and set survivorClaimAge for the enhanced
     mode below.
   · ENHANCED (opt-in — survivorClaimAge set, whole years):
     the survivor benefit prices under the SSA rules: the
     survivor FRA table (survivorFraMonths — NOT the retirement
     FRA), the 28.5% maximum reduction spread from age 60
     (survivorReductionFactor), the widow(er)'s limit (the
     greater of the deceased's reduced benefit and 82.5% of
     the deceased's PIA, when the deceased claimed early),
     delayed credits accrued to the month of death when the
     deceased died before claiming (whole-year: 8% per whole
     year from FRA to death, capped at 70), and eligibility
     from age 60. The survivor still receives only the larger
     of their own benefit and the survivor benefit. The PIA is
     backed out of the deceased's entered anchor exactly as
     ssAnnualAtClaimAge backs it out (anchor ÷ the anchor
     age's factor); when no anchor age was entered the PIA
     cannot be derived and the enhanced side prices $0 (the
     own benefit stands). Whole-year approximation throughout:
     ages are whole years, so a claim at "age 62" prices the
     age-62 row exactly and fractional months are not modeled.
   Never auto-assigned: the enhanced mode runs only on an
   explicitly entered survivorClaimAge, and no claiming age is
   ever invented for a survivor. */

// One survivor year's benefit under the ENHANCED mode: the
// larger of the survivor's own benefit this year and the SSA
// survivor benefit for this year ($0 for the survivor side
// before the survivor's claiming age — the earlier of which
// is 60). See the mode note above for the rules priced here.
export function survivorBenefitAnnualEnhanced(args: {
  deceasedAnchorAnnual: number; // entered yearly benefit at the deceased's entered start age
  deceasedAnchorAge: number | null; // the deceased's entered start age (= their claim age); null = no benefit entered
  deceasedBirthYear: number;
  deceasedDeathAge: number; // whole-year age at death
  survivorBirthYear: number;
  survivorAge: number; // whole-year age this year
  survivorClaimAge: number; // the opted-in survivor claiming age (whole years)
  ownAnnualThisYear: number; // survivor's own benefit this year ($0 when own claim age not reached)
}): number {
  const { deceasedAnchorAnnual, deceasedAnchorAge } = args;
  if (deceasedAnchorAnnual <= 0 || deceasedAnchorAge == null) {
    return r2(args.ownAnnualThisYear);
  }
  const anchorFactor = ssBenefitFactor(deceasedAnchorAge, args.deceasedBirthYear);
  if (anchorFactor <= 0) return r2(args.ownAnnualThisYear);
  const pia = deceasedAnchorAnnual / anchorFactor;
  // Clamped to the claiming window (60–70): below 60 the
  // survivor cannot claim yet (the own benefit prices until
  // the claiming age, below); above 70 no further credit
  // accrues, so 70 is the effective cap.
  const claimAge = Math.min(70, Math.max(60, Math.round(args.survivorClaimAge)));
  if (args.survivorAge < claimAge) return r2(args.ownAnnualThisYear);
  const reduction = survivorReductionFactor(claimAge, args.survivorBirthYear);
  let survivorBenefit: number;
  if (args.deceasedDeathAge >= deceasedAnchorAge) {
    // The deceased was receiving. ORDERING — verified against
    // POMS RS 00615.320 §A.3 (not the first draft's guess):
    // the survivor's own claiming-age reduction applies FIRST
    // to the deceased's base benefit, and the widow(er)'s
    // limit then CAPS the reduced amount at the greater of
    // the deceased's reduced benefit and 82.5% of the PIA.
    // It is a cap on the reduced benefit, NOT a base to be
    // reduced a second time. RS 00615.320 §A.3: "The RIB LIM
    // will apply when the WIB after adjustment for the family
    // maximum and reduction for age is more than BOTH 82 1/2
    // percent of the NH's death PIA and the RIB or DIB if
    // they were alive." Corroboration: a worker who claimed
    // at 62 leaves a survivor who claims at 60 with 71.5%
    // of the PIA — not 71.5% of 82.5% of the PIA — and the
    // survivor reaches the full 82.5% of PIA at about age
    // 62–62½, when the shrinking reduction first lets the
    // reduced benefit hit the cap (Maximize My Social
    // Security, "Can The Benefit Limits Imposed By RIB-LIM
    // Cause Surviving Spouses To Reach The Maximum Widow's
    // Benefit Before FRA?", 2019-10-12; the same 71.5%-of-PIA
    // floor at 60 is stated in the SSA-4111 election form's
    // limit note, which calls the limit a MAXIMUM).
    // The base is the PIA when the deceased claimed EARLY
    // (the limit's own base, RS 00615.322 §D.1) and the
    // deceased's benefit INCLUDING delayed credits when the
    // deceased claimed at or after FRA (20 CFR §404.338(b);
    // the limit caps only a worker who claimed early, and
    // reducing the bare PIA would otherwise strip the
    // credits: a survivor at FRA of a worker who claimed at
    // 70 is owed the 124% benefit, not 100% of PIA).
    const fraYears = fullRetirementAgeMonths(args.deceasedBirthYear) / 12;
    const base =
      deceasedAnchorAge < fraYears ? pia : deceasedAnchorAnnual;
    const cap = Math.max(deceasedAnchorAnnual, 0.825 * pia);
    survivorBenefit = Math.min(base * reduction, cap);
  } else {
    // The deceased died before claiming: the base is the PIA
    // plus delayed retirement credits accrued to the month of
    // death (whole-year: 8% per whole year from FRA to the
    // death age, capped at 70 — no credits before FRA), then
    // reduced for the survivor's own claiming age. No
    // widow(er)'s-limit cap applies: the limit caps only a
    // benefit on a worker who claimed early.
    const fraYears = fullRetirementAgeMonths(args.deceasedBirthYear) / 12;
    const drcYears = Math.min(
      Math.max(0, args.deceasedDeathAge - fraYears),
      Math.max(0, 70 - fraYears),
    );
    survivorBenefit = pia * (1 + 0.08 * drcYears) * reduction;
  }
  return r2(Math.max(args.ownAnnualThisYear, survivorBenefit));
}

/* ---------------- First-RMD deferral (Engine Review 5, E5-S2) ----
   Shared settle step for one person's RMD in one year, used by
   the Roth march (simulateRothPlan) and the work-years roll
   (priceOneWorkYear) so the two engines can never disagree
   about what deferral means. `state` is the per-person
   deferral state the caller carries across years (the march's
   locals; the roll's threaded object): whether a positive RMD
   has ever been computed for that person, and the amount
   deferred from the prior year, still owed. The caller passes
   `carryIn` only for the march's first simulated year (an
   amount an earlier engine already deferred — otherwise 0);
   `deathYearForPerson` only for the deceased's death year
   (a death voids a new deferral: the amount is owed, so it is
   taken that year — a pending amount from a prior year is
   still paid that year, on top of the year's own RMD). An
   election that is absent / false, a year that is not the
   person's first RMD year, and a $0 computed RMD all settle
   to the computed amount with nothing deferred — the pre-
   deferral behavior, exactly. */
export type FirstRmdDeferralState = {
  hadPrimary: boolean;
  hadSpouse: boolean;
  pendingPrimary: number;
  pendingSpouse: number;
};

export function settleFirstRmdDeferral(
  state: FirstRmdDeferralState,
  args: {
    who: "primary" | "spouse";
    computed: number; // the RMD computed on the prior Dec 31 balance (rmdForYear / uniformRmdFor)
    deferElected: boolean;
    deathYearForPerson: boolean;
    carryIn: number; // already-deferred amount owed into this year (march first year only; 0 elsewhere)
    // The owner has attained the RMD age this year (age >=
    // ceil(rmdAgeForBirthYear(birthYear))). The FIRST RMD YEAR
    // is the attainment year by statute (SECURE 2.0 §107) —
    // even when that year's computed RMD is $0 (zero
    // prior-year-end balance): the attainment year still
    // counts, so it sets had (and an election applied to it
    // defers $0), and a later positive-balance year cannot
    // defer. Without the flag the march/roll and the
    // single-year pricer disagreed on exactly that case (the
    // pricer seeds had from the age; the settle only counted
    // a positive computed RMD). isFirst still requires a
    // positive computed RMD — the deferred amount itself is
    // only ever a positive computed RMD.
    rmdAgeReached?: boolean;
  },
): { pay: number; deferredThisYear: number; deferredPaid: number } {
  const who = args.who;
  const pending =
    who === "primary" ? state.pendingPrimary : state.pendingSpouse;
  const had = who === "primary" ? state.hadPrimary : state.hadSpouse;
  const isFirst = args.computed > 0 && !had;
  if (args.computed > 0 || args.rmdAgeReached === true) {
    if (who === "primary") state.hadPrimary = true;
    else state.hadSpouse = true;
  }
  let pay = args.computed;
  let deferredThisYear = 0;
  let deferredPaid = 0;
  if (args.deferElected && isFirst && !args.deathYearForPerson) {
    // First RMD year, deferred: nothing is taken this year;
    // the computed amount is owed by April 1 of next year.
    // (A pending amount — unreachable in the march/roll, whose
    // state only ever holds one — would carry forward beside it
    // rather than being dropped.)
    deferredThisYear = args.computed;
    pay = 0;
    if (who === "primary") state.pendingPrimary = pending + args.computed;
    else state.pendingSpouse = pending + args.computed;
  } else {
    // Every other year: the year's own RMD plus anything
    // deferred from the prior year (the two-RMD year).
    deferredPaid = pending;
    pay = args.computed + pending;
    if (who === "primary") state.pendingPrimary = 0;
    else state.pendingSpouse = 0;
  }
  if (args.carryIn > 0) {
    deferredPaid += args.carryIn;
    pay += args.carryIn;
  }
  return {
    pay: r2(pay),
    deferredThisYear: r2(deferredThisYear),
    deferredPaid: r2(deferredPaid),
  };
}

export type RothStrategy = {
  id: string;
  name: string;
  ceilings: FillCeilings | null; // null = Do Nothing
  // Lifetime-Tax Optimizer variants (both default off; every
  // pre-optimizer strategy runs with them unset, unchanged).
  // guardrail: within a year, stop filling at the first $100 step
  // whose effective marginal rate would exceed the strategy's own
  // bracket ceiling rate (see fillConversion). Only meaningful
  // with a bracket ceiling — the target IS that bracket's rate.
  guardrail?: boolean;
  // bunching: in ACA-active years inside the window, alternate —
  // convert on even ACA years (ignoring the ACA cliff cap, which
  // bunching candidates never carry) and convert $0 on odd ACA
  // years, preserving that year's premium credit in full. Years
  // with nobody on the marketplace fill normally.
  bunching?: boolean;
  // gainsHarvest: deliberate tax-gain harvesting in the taxable
  // account. When on, AFTER each year's draws and conversions
  // have settled, the engine sells and immediately rebuys
  // taxable holdings to realize gains up to the year's REMAINING
  // 0% long-term-capital-gains space, stepping the taxable
  // basis up by the harvested amount so those gains are never
  // taxed later. The harvest takes only leftover space — it
  // never creates space and never displaces a draw or a
  // conversion — and it respects every ceiling the strategy
  // carries (harvested gains are MAGI: the ACA cliff when the
  // cliff cap is on, the IRMAA tier cap and custom MAGI cap on
  // MAGI, the bracket / 0%-gains caps on taxable income), never
  // exceeding the taxable balance or the available unrealized
  // gain (balance − basis dollars; see the basis ledger in
  // simulateRothPlan). Absent / false = off, and the plan
  // prices bit-identically to before.
  gainsHarvest?: boolean;
};

export const ROTH_COMPARE_STRATEGIES: RothStrategy[] = [
  { id: "none", name: "Do Nothing", ceilings: null },
  {
    id: "fill12",
    name: "Fill 12%",
    ceilings: { ...NO_CEILINGS, bracketTopPct: 12 },
  },
  {
    id: "fill22",
    name: "Fill 22%",
    ceilings: { ...NO_CEILINGS, bracketTopPct: 22 },
  },
  {
    id: "fill22-irmaa1",
    name: "Fill 22% capped at IRMAA Tier 1",
    ceilings: { ...NO_CEILINGS, bracketTopPct: 22, irmaaTierCap: 1 },
  },
  {
    id: "fill-aca",
    name: "Fill capped at ACA cliff",
    ceilings: { ...NO_CEILINGS, acaCliffCap: true },
  },
];

export type RothYearWarning = {
  kind: "irmaa" | "aca" | "torpedo" | "college";
  text: string;
};

export type RothFillCap = {
  kind: "bracket" | "ltcgZero" | "irmaa" | "magi" | "acaCliff" | "preserve";
  label: string;
  cap: number;
  // The final priced figure measured against this cap (taxable
  // income for bracket / 0%-gains caps, MAGI for IRMAA / custom
  // caps, ACA MAGI for the cliff).
  actual: number;
  room: number;
  // True when the next $100 conversion step would cross this cap
  // — i.e. this cap is what stopped the fill.
  bound: boolean;
};

export type RothYearDetail = {
  // Income pieces (all engine-priced for the settled year).
  priorPretaxBalance: number; // Dec 31 balance the RMD divides
  rmdDivisor: number | null;
  rmdTable: "joint" | "uniform" | null;
  // Per-spouse RMD split (Part 1 / Part 2): each spouse's own
  // prior Dec 31 balance, divisor, table, and RMD. In a combined
  // (survivor) year the whole RMD sits on the survivor's side.
  priorPretaxPrimary: number;
  priorPretaxSpouse: number;
  rmdPrimary: number;
  rmdSpouse: number;
  rmdDivisorPrimary: number | null;
  rmdDivisorSpouse: number | null;
  rmdTablePrimary: "joint" | "uniform" | null;
  rmdTableSpouse: "joint" | "uniform" | null;
  // First-RMD deferral (Engine Review 5, E5-S2): the amount
  // deferred THIS year (a first RMD year priced at $0) and the
  // amount deferred from a prior year — or carried in from the
  // work-years roll — PAID this year (part of rmdPrimary /
  // rmdSpouse above, named here so the two-RMD year is
  // readable — except in a combined survivor year, where a
  // deceased's deferred-paid is part of the SURVIVOR's side
  // RMD, the combined balance sitting there; see the march's
  // combined branch). All four are $0 on a plan with no deferral.
  rmdDeferredPrimary: number;
  rmdDeferredSpouse: number;
  rmdDeferredPaidPrimary: number;
  rmdDeferredPaidSpouse: number;
  // Survivor Social Security mode (Engine Review 5, E5-S1):
  // null when no survivor scenario prices this year;
  // "simplified" when the year prices the max-of-two rule,
  // "enhanced" when it prices the opted-in survivor claiming
  // age (survivorClaimAge, the entered age, echoed beside it).
  survivorSsMode: "simplified" | "enhanced" | null;
  survivorClaimAge: number | null;
  // The filing status this year was actually priced under —
  // the plan's own status, or "single" after the death year of
  // an enabled survivor scenario.
  filingStatus: FilingStatus;
  isDeathYear: boolean;
  isSurvivorYear: boolean; // priced as the survivor alone (year > death year)
  otherOrdinary: number;
  extraPreTaxDraw: number;
  // The two components of extraPreTaxDraw (display only, like
  // everything in this detail; extraPreTaxDraw is their sum —
  // the amount the priced AGI actually carries):
  // · pretaxSpendingDraw — the pre-tax draw for SPENDING alone
  //   (the settlement's extraDraw): money out of pre-tax BY
  //   CHOICE for the year's spending. runRothCompare's
  //   pretaxOutByChoiceCents is the conversion plus THIS
  //   component only (build v127; audit S-10).
  // · pretaxTaxDebit — the pre-tax debits that paid the tax
  //   bill alone (the settlement feedback: the pre-tax legs
  //   of the debit chain that pays the tax bill — the
  //   overflow and reprice-delta debits). It is NOT money
  //   out by choice; it belongs to runRothFunding's
  //   pretaxDrawCents, which adds it to the spending draw.
  pretaxSpendingDraw: number;
  pretaxTaxDebit: number;
  // HSA TAX DEBIT (Engine Review C9, Build 4 — W2-D1): the
  // HSA debits that paid the tax bill alone — the settlement
  // feedback for the HSA leg (the whole distribution is
  // ordinary income, so this is the amount the priced AGI
  // carries from the HSA). It is NOT money out by choice;
  // it belongs to runRothFunding's hsaDrawCents, which
  // carries the same distribution as a funding source. The
  // detail's income pieces sum to AGI as extraPreTaxDraw +
  // rothEarningsIncome + hsaTaxDebit + the other ordinary
  // lines (interest, dividends, RMD, conversion, SS
  // taxable, gains). $0 in every year whose earlier debit
  // legs cover the bill. Display only — no priced total is
  // derived from it.
  hsaTaxDebit: number;
  // ROTH EARNINGS INCOME (Engine Review C9, Build 2 — W3):
  // the non-qualified earnings portion of the year's Roth
  // draws, priced as ordinary income — the Roth part of
  // the income the priced AGI carries. It is NOT inside
  // extraPreTaxDraw above (that line is the pre-tax split
  // only, S-10): the detail's income pieces sum to AGI as
  // extraPreTaxDraw + rothEarningsIncome + hsaTaxDebit + the
  // other ordinary lines (interest, dividends, RMD,
  // conversion, SS taxable, gains). $0 in a qualified or basis-covered
  // year. Display only — no priced total is derived from it.
  rothEarningsIncome: number;
  ltcg: number;
  // The PRICED long-term result and §1211(b) allowance
  // (display only, like everything in this detail; P-S9,
  // parity audit): ltcg above is the year's GROSS realized
  // gains (draws + injected + harvested), but pricing routes
  // the year through the loss ledger — an entering
  // carryforward nets against the gross first, and a net
  // capital loss prices an allowance against ordinary
  // income — so the figures that actually compose the year's
  // AGI are these two: ltcgNet is the ledger's net result
  // (the gross figure itself when no carryforward entered —
  // the ledger transform is the identity there), and
  // capitalLossAllowance is the allowance the year priced in
  // EVERY case: the ledger's allowance when a carryforward
  // entered (the same figure lossAllowance below carries),
  // and min(cap, −gross) on a no-carry-in loss year, where
  // lossAllowance likewise carries the ledger's allowance
  // since the year-end reconciliation runs on the year's
  // own net loss too (SHOULD-1, internal review round 1). A consumer
  // decomposing the year's income (the Tax Plan income-stack
  // chart) must read THESE, exactly as the single-year
  // pricer's result carries ltcgNet / capitalLossAllowance:
  // max(0, ltcgNet) + qualifiedDividends −
  // capitalLossAllowance is the gains-side contribution
  // priceYear priced into AGI.
  ltcgNet: number;
  capitalLossAllowance: number;
  // Taxable yield income priced this year (TAXABLE YIELDS):
  // the dividend yield × the year's starting taxable balance
  // (the TOTAL distribution — priced split between the stacks
  // by the plan's qualified share, contract v138: the
  // qualified part inside gainsInTaxableIncome and its
  // 0 / 15 / 20 split, the non-qualified part inside
  // ordinaryTaxableIncome), and the interest yield × the
  // same balance, priced on the ordinary stack. Display lines
  // like everything in this detail — the priced totals above
  // already include them (in agi / magi / acaMagi and in the
  // tax stacks). qualifiedDividends is the qualified part of
  // dividendIncome (the part priced on the gains stack), so
  // the non-qualified part is dividendIncome −
  // qualifiedDividends, exactly the pricer's own split.
  dividendIncome: number;
  interestIncome: number;
  qualifiedDividends: number;
  // Spend-from-cash (display only, like everything in this
  // detail): the part of the year's spending need the cash
  // sleeve paid, and the sleeve's balance at year end ($0 in
  // every year unless the plan sets spendFromCashPct; in
  // tiers mode the year-end figure is the cash tier's own
  // balance, so the two ledgers agree to the cent).
  cashSpend: number;
  cashSleeveEnd: number;
  // Flexible spending (display only, like everything in this
  // detail): the year's UNCUT spending need (annualSpending
  // from the retirement-age year on, $0 before it) and the
  // amount the guardrail cut from it this year ($0 in every
  // year flex is off or untriggered). funding.spending stays
  // the EFFECTIVE (post-cut) need; spendingBase − flexCut is
  // that same effective need.
  spendingBase: number;
  flexCut: number;
  // ACA premium reconciliation (display only, like everything
  // in this detail): the net premium annualSpending embeds
  // (the plan's acaEmbeddedNetPremium, $0 when the plan does
  // not separate one out), the year's ACTUAL net premium at
  // the settlement's priced credit (benchmark − the credit
  // the settlement priced; $0 in a year the reconciliation
  // does not engage), and the signed adjustment the year's
  // funded spending carried versus its base need
  // (acaPremiumNet − acaPremiumEmbedded: positive = the year
  // funded MORE than annualSpending because its credit came
  // in under the embedded assumption — the over-cliff case —
  // negative = it funded less). funding.spending is the
  // year's effective need including this adjustment.
  acaPremiumEmbedded: number;
  acaPremiumNet: number;
  acaPremiumAdjustment: number;
  // Gain harvesting (display only, like everything in this
  // detail): the gain the year's harvest realized into the 0%
  // space after settlement ($0 unless the strategy harvests),
  // and the taxable basis-dollars ledger at year end — after
  // the year's draws reduced it pro-rata and the harvest
  // stepped it up; basis dollars never grow.
  gainsHarvested: number;
  taxableBasisDollars: number;
  // YEAR-END TIER LEDGER (Engine Review core 2026-11-21,
  // Build 1 — dynamic re-anchor state): the taxable pool's
  // tier ledger at year end, null when tiers are inactive.
  // The dynamic roll-forward resumes from this snapshot, so
  // a re-anchored march carries the exact dollar ledger
  // instead of the lossy percentage round-trip. Tiers with
  // bal<=0 AND basis<=0 are dropped as empty; bal=0/basis>0
  // tiers are kept — their basis counts in
  // taxableBasisDollars exactly as in the uninterrupted
  // march. Each entry carries the cash-tier flag (the cash
  // tier's identity across re-anchors).
  tiersEnd: TierLedgerSnapshotEntry[] | null;
  // YEAR-END ROTH ACCOUNT SPLIT (Engine Review core
  // 2026-11-21, Build 1 fix round — MUST-C1): the Roth
  // pool's split between the Roth IRA and the designated
  // Roth employer plan at year end, totals and the spouse's
  // share of each, at full precision like tiersEnd above
  // (the balances carry full precision; rounding them
  // here would drift the re-anchored balance by sub-cents
  // per re-anchor). The dynamic roll-forward resumes from
  // this split, so a re-anchored march rebuilds its Roth
  // ledgers from the grown split instead of the plan's
  // opening split. The primary's share of each account is
  // the total less the spouse's share. Published
  // unconditionally, like tiersEnd — the lean marches the
  // optimizer prices still carry it.
  rothIraEnd: number;
  rothEmployerEnd: number;
  rothIraEndSpouse: number;
  rothEmployerEndSpouse: number;
  // PER-ACCOUNT CONTRIBUTION BASIS (fix round 2 —
  // SHOULD-C2-2): each account's remaining contribution
  // basis at year end, from the grown ledgers — always a
  // number (the ledger stores 0 when the basis was never
  // entered; entered-ness itself rides in the optimizer's
  // own state null-ness, which the debit preserves). The
  // dynamic roll-forward resumes from this split, so a
  // re-anchored march rebuilds its Roth ledgers from the
  // true post-draw split instead of re-splitting the
  // remaining total by balances. Published unconditionally,
  // like the split balances above — the lean marches the
  // optimizer prices still carry it.
  rothContribIraEnd: number;
  rothContribEmployerEnd: number;
  rothContribIraEndSpouse: number;
  rothContribEmployerEndSpouse: number;
  // APPENDED CONVERSION LOT (Engine Review core 2026-11-21,
  // Build 1 fix round 3 — MUST-C3-1/C3-2): the amount the
  // year's settlement actually appended to each owner's IRA
  // ledger — the rothIn share, net of the opening
  // withholding (the year's tax bill paid out of the
  // conversion when payTaxFrom is "conversion") and
  // excluding the already-converted amount, which never
  // moves (it is already in Roth at year start). The
  // dynamic roll-forward resumes from this amount, so a
  // re-anchored march appends the net lot instead of the
  // gross funding.conversion — the gross figure overstates
  // the tracked lot by the withheld amount (MUST-C3-1)
  // and by the YTD amount (MUST-C3-2), and the next Roth
  // draw reaching the lots tier then shields that much
  // earnings income the true march prices. Published
  // unconditionally, like the split balances above — the
  // lean marches the optimizer prices still carry it.
  // (The top-up's later shrink of this lot is NOT in this
  // figure — it applies after the spending draw — see
  // rothLotsEndP/S below, which carry the post-draw,
  // post-top-up lots standing.)
  rothConversionLotP: number;
  rothConversionLotS: number;
  // YEAR-END CONVERSION LOTS (Engine Review core 2026-11-21,
  // Build 1 fix round 3 — SHOULD-C3-1): the IRA conversion
  // lots standing at year end per owner — the appended lot
  // after the same-year draw consumed part of it and the
  // top-up shrank the remainder (the lot step first, then
  // the residual consumption of older lots through the IRA
  // ledgers' composition), plus the $0-balance backstop.
  // The dynamic roll-forward resumes from these lots, so a
  // re-anchored march carries the march's own post-everything
  // lots instead of the advance's append-then-debit model:
  // the top-up shrink applies AFTER the draw, so no
  // append-time amount can express it — the top-up lot-shrink
  // diverges a re-anchored march on its own (proved on the
  // TF-to-RF isolation shape: withheld $0, top-up $316.67 +
  // $307.79, net diff −$169.41, firstDiv 2030). Published
  // unconditionally, like the split balances above.
  // Entered-ness rides in the optimizer's own state, exactly
  // like the contribution overwrite: an unentered ledger's
  // lots are never passed to a re-anchor.
  rothLotsEndP: RothConversionLotInput[];
  rothLotsEndS: RothConversionLotInput[];
  // BASIS-DRIFT surfacing (display only): the year's realized
  // gain from ORDINARY draws alone — tax payments taken from
  // Taxable plus spending draws, priced pro-rata at the basis
  // ratio in force as they left (the settlement's
  // realizedGains; excludes any injected sale gain and any
  // harvested gain, which are separate lines above / in ltcg).
  drawGains: number;
  // Washington excise surfacing (T3; display only, like
  // everything in this detail): the year's WA-allocated
  // long-term gains entering the excise base, the excise's
  // standard deduction, and the taxable Washington capital
  // gains after deductions — so a $0 state-tax year shows
  // WHY (gains under the deduction), not just $0. All $0 on
  // the flat-rate path. The excise's charitable deduction
  // prices from the plan's one charitable input (T5 — the
  // itemized charitable component) and is $0 whenever the
  // plan enters none.
  waGains: number;
  waStandardDeduction: number;
  waTaxableGains: number;
  // Itemized-vs-standard surfacing (T5; display only, like
  // everything in this detail): the year's itemized total
  // after the §164(b)(7) SALT cap, the SALT amount allowed
  // after that cap, and which side of the greater-of
  // comparison the year's deduction took — so a year shows
  // WHICH deduction won, and by how much (itemizedDeduction
  // against standardDeduction above). All $0 / "standard"
  // in every year of a plan with no itemized inputs.
  itemizedDeduction: number;
  itemizedSaltAllowed: number;
  deductionTaken: "standard" | "itemized";
  // 2026 deduction trio surfacing (display only, like
  // everything in this detail): the charitable amount
  // allowed inside the itemized total after the
  // §170(b)(1)(I) floor, the §68 reduction taken off the
  // itemized total, and the §170(p) non-itemizer
  // charitable deduction applied below the line (§63(b)(4):
  // inside this year's deductions as part of the standard
  // side; NOT inside agi / magi / acaMagi).
  // All $0 in every year priced under the 2025 law row and
  // in every year with no charitable input.
  itemizedCharitableAllowed: number;
  section68Reduction: number;
  nonItemizerCharitableDeduction: number;
  // Education credits (T6; display only, like everything
  // in this detail): the year's §25A credits under the
  // winning allocation — the tentative AOTC after its
  // phase-out, the tentative Lifetime Learning Credit
  // after its phase-out, the choice taken, the
  // nonrefundable portion applied against the year's
  // federal tax (already inside federalTax — this line
  // names the component), and the refundable AOTC
  // portion (the same figure RothYear carries at top
  // level; it is NOT inside federalTax — the plan score
  // credits it separately). All $0 / "none" in every year
  // with no entered expenses.
  educationAotc: number;
  educationLlc: number;
  educationChoice: "aotc" | "llc" | "none";
  educationNonrefundable: number;
  educationRefundable: number;
  // Alternative minimum tax (T7; display only, like
  // everything in this detail): the year's AMTI, the
  // §55(d) exemption after its phase-out, the tentative
  // minimum tax, and the AMT owed — the excess over the
  // year's regular tax, already inside federalTax (this
  // line names the component). amtOwed is $0 in every
  // year the tentative tax does not exceed the regular
  // tax; the other three lines are priced in every year
  // regardless, so a $0 year shows its AMT position, not
  // just $0.
  amti: number;
  amtExemption: number;
  amtTentativeTax: number;
  amtOwed: number;
  // Capital-loss carryforward ledger (T4; display only, like
  // everything in this detail): the loss carried INTO the
  // year (short-term / long-term, character preserved), the
  // part of it this year's gains absorbed, the §1211(b)
  // allowance priced against ordinary income this year, and
  // the loss carried OUT into the next year. All $0 in every
  // year of a plan with no entering carryforward: the
  // march's own years never realize a net capital loss (the
  // basis ledger's 0 ≤ basis ≤ balance invariant prices
  // every draw at a gain rate in [0, 1]), so the entering
  // input is the ledger's only source.
  lossCarryInSt: number;
  lossCarryInLt: number;
  lossAbsorbed: number;
  // The Washington-attributable part of lossAbsorbed
  // (build v101, display only like the rest of this
  // ledger block): the amount this year's Washington
  // excise base was reduced by — the gross gains on the
  // year's waGains line exceed this line's base reduction
  // by exactly the non-Washington absorption. $0 in every
  // year of a plan with no Washington-attributable
  // carryforward entered.
  lossWaAbsorbed: number;
  lossAllowance: number;
  lossCarryOutSt: number;
  lossCarryOutLt: number;
  // The Washington-attributable parts of the year's
  // carry-in and carry-out, by character (follow-up #4,
  // engines review round 2; display only like the rest of
  // this ledger block): the portions of lossCarryInSt /
  // lossCarryInLt that entered the year attributed to
  // Washington-allocated sales, and the portions of
  // lossCarryOutSt / lossCarryOutLt that leave it still so
  // attributed (the ledger's reconciled waCarryOut — the
  // entering attribution less its pro-rata share of the
  // year's gains-absorption and of the allowance actually
  // used). Each is a portion of its character's total,
  // never more. Before these fields the detail surfaced
  // only the absorbed Washington part (lossWaAbsorbed
  // above), so a consumer reconstructing the year — the
  // Playground's saved-plan-year loader — could copy the
  // federal carry-in but had no source for the Washington
  // half and priced the year's excise on the gross gains.
  // All $0 in every year of a plan with no
  // Washington-attributable carryforward entered.
  lossCarryInWaSt: number;
  lossCarryInWaLt: number;
  lossCarryOutWaSt: number;
  lossCarryOutWaLt: number;
  taxExemptInterest: number;
  provisionalIncome: number;
  ssTaxable: number;
  agi: number;
  // Deductions → taxable income.
  baseStandardDeduction: number;
  age65AddonTotal: number;
  count65: number;
  standardDeduction: number;
  seniorDeduction: number;
  deductions: number;
  // Tax stack.
  ordinaryTaxableIncome: number;
  gainsInTaxableIncome: number;
  bracketLayers: BracketLayer[];
  gainsAt0: number;
  gainsAt15: number;
  gainsAt20: number;
  ordinaryTax: number;
  ltcgTax: number;
  niit: number;
  stateTax: number;
  // Law + state-tax provenance (Engine Review 3, E3-S1/E3-S2):
  // the law row this year actually priced under, and how its
  // state tax was priced — copied from the shared priceYear
  // result, so a plan year names its row and its state-tax
  // basis in the same place it shows the tax. Pure metadata.
  lawProvenance: LawProvenance;
  stateTaxProvenance: StateTaxProvenance;
  // The fill decision.
  fill: {
    inWindow: boolean;
    windowStartAge: number;
    windowStopAge: number;
    // "converted" when the strategy converted this year;
    // otherwise the engine's reason there was no conversion.
    outcome:
      | "converted"
      | "outside-window"
      | "no-ceilings"
      | "pretax-empty"
      | "bunching-off-year"
      | "era-cliff-off"
      | "aca-inactive-only-ceiling"
      | "no-room-under-ceilings"
      | "reserve-floor"
      | "already-converted-only";
    boundLabel: string | null; // what stopped the fill, when it stopped at something
    caps: RothFillCap[];
  };
  // IRMAA both directions: what this year's MAGI sets, and what
  // set this year's payment.
  irmaa: {
    tierSet: number;
    premiumYear: number; // year + 2
    paidTier: number | null;
    paidSourceYear: number | null;
    paidSourceMagi: number | null;
    // The filing status recorded for the lookback year —
    // the status THAT year's return was filed under, which
    // is the table the paid tier was graded on (Build E;
    // SSA POMS HI 01101.010 / HI 01101.020). It differs
    // from this premium year's own filing status exactly
    // in the survivor window: the two premium years after
    // a death still read joint returns. Null whenever
    // paidTier is null (no lookback recorded).
    paidSourceFilingStatus: FilingStatus | null;
    personsOnMedicare: number;
    // LOOKBACK AVAILABILITY (Engine Review 6, E6-S1): the
    // year the surcharge reads (this year − 2), whether a
    // MAGI + filing status is recorded for it, and whether
    // the surcharge is KNOWN. surchargeKnown is false
    // exactly when someone is on Medicare this year and
    // no lookback entry exists — then paidTier is null and
    // irmaaPaid is $0, and that $0 is UNKNOWN, not a
    // computed $0 surcharge: a computed zero is tier 0
    // with lookbackAvailable true. Nobody on Medicare
    // means no surcharge is due, so surchargeKnown is
    // true regardless of the lookback record.
    lookbackYear: number;
    lookbackAvailable: boolean;
    surchargeKnown: boolean;
  };
  // ACA for the year (priced figures only when `priced`).
  aca: {
    active: boolean;
    priced: boolean;
    householdSize: number;
    benchmark: number | null;
    fpl: number | null;
    cliff: number | null;
    pctFpl: number | null;
    applicablePct: number | null;
    overCliff: boolean;
    // ELIGIBILITY (Engine Review 6, E6-S2): true when the
    // year's ACA MAGI is under 100% FPL — the credit is $0
    // under the standard §36B income test, with the reason
    // in eligibilityNote (null when not below 100%). False
    // when the year prices no credit at all (priced false).
    below100Fpl: boolean;
    eligibilityNote: string | null;
  };
};

/* Year-funding ledger (YEAR FUNDING build): the settled year's
   cash needs and the flows that funded them, captured from the
   settlement internals themselves (settleYear's own amounts and
   debit splits — never re-derived outside the engine). All
   figures are DOLLARS, like every figure on RothYear.
   NEEDS: spending (the year's spending need — annualSpending
   from the retirement-age year on, $0 before it; when the
   plan separates an embedded ACA premium out of
   annualSpending, the year's ACTUAL net premium at its
   priced credit in place of the embedded one — see
   acaPremiumAdjustment on the year's detail), federalTax
   (the year's final federal tax PLUS any pre-59½ withholding
   penalty — the penalty is paid to the IRS as part of the
   federal withholding and has no separate need column),
   stateTax, irmaa (Medicare premium surcharges paid this
   year), healthPremium (build v208: the year's NET health
   premium — marketplace net of its priced credit plus
   Medicare base premiums — when the plan enters the health
   premium term; spending then excludes it, so the two
   never double-count).
   SOURCES are APPLIED amounts under one stated attribution
   waterfall, so the sources sum to the needs (the cash
   identity) by construction — with two explicit reconciling
   lines when the year's balances run out: spendShortfall
   (unfunded spending) and unpaidTax (the part of the tax
   bill no balance could pay), so sources + spendShortfall +
   unpaidTax = needs in every year:
     1. Cash income — Social Security, the RMD, other ordinary
        income, in that order — applied first (the engine's
        cashIn pool: income covers spending first, the surplus
        covers tax via taxFromCash). Income beyond the year's
        needs is saved into Taxable by the engine and is NOT a
        source here, so an applied amount never exceeds what
        that income actually paid for.
     2. Taxable yield income — interest, then dividends —
        applied next. Yield cash is reinvested in the engine's
        balance mechanics (it raises the basis ledger, never
        the balance), so its application is taken against the
        year's taxable sales, spending sales first, then tax
        sales, then the pre-tax draw, then the Roth draw: the
        taxableSold* fields below are therefore NET of the
        yield cash applied to them, while their GROSS split
        (spending vs tax) is the settlement's own — the
        spending draw the draw-order loop made, and the tax
        channel's sales (the payTaxFrom channel respecting the
        protect-minimum, plus the taxable shares of the unpaid-
        tax debits and the settlement / harvest reprice deltas).
     3. Account draws for what remains: cashSpend (the year's
        spend-from-cash share — the pool's cash sleeve paying
        part of the spending need first, at 100% basis with no
        gain realized; $0 unless the plan sets
        spendFromCashPct), pretaxDraw (the year's
        extra pre-tax spending draw plus every pre-tax amount
        applied to the tax bill — conversion withholding
        including the penalty gross-up, and pre-tax debits),
        taxableSoldForSpending / taxableSoldForTax (net, above),
        rothDraw (the Roth spending draw plus Roth debits
        applied to the tax bill).
   salarySurplus is $0 in this engine: plan pricing has no
   salary flow (work years are priced by the separate
   work-years model), so there is never salary surplus to
   apply. conversion is the year's total priced conversion —
   shown for the deep view only; a conversion is a transfer
   between buckets, not a funding source (the tax it creates
   sits inside the year's tax needs, and any amount withheld
   from it for that tax is inside pretaxDraw). harvestSold is
   the gain the year's harvest realized by selling and
   immediately rebuying — proceeds reinvested, no cash leaves,
   neither a source nor a need. */
export type RothYearFunding = {
  spending: number;
  federalTax: number;
  stateTax: number;
  irmaa: number;
  // Health premium (build v208): the year's NET health
  // premium funded as its own need — the marketplace net
  // premium (entered gross less the settlement's priced
  // credit, capped at the gross) plus the Medicare base
  // premium for the year's persons on Medicare. It is a
  // NEED beside irmaa: `spending` above EXCLUDES it, so
  // spending + healthPremium + federalTax + stateTax +
  // irmaa is the year's total need and the cash identity
  // (sources + spendShortfall + unpaidTax = needs) foots
  // exactly as before. $0 in every year of a plan whose
  // health premium term is not entered.
  healthPremium: number;
  ss: number;
  rmd: number;
  otherIncome: number;
  // Tax-exempt interest (municipal-bond interest): cash the
  // household receives and spends, so a funding source — its
  // own row, not folded into other income, because it is not
  // ordinary income. $0 in every year with no tax-exempt
  // interest entered. (It is NOT yield: the dividend /
  // interest yield is reinvested and its funding rows are
  // $0; this is a separate entered annual amount, received
  // as cash.)
  taxExempt: number;
  interestYield: number;
  dividendYield: number;
  pretaxDraw: number;
  taxableSoldForSpending: number;
  taxableSoldForTax: number;
  // Spend-from-cash: the part of the year's spending need the
  // cash sleeve paid (one of the thirteen funding sources; see the
  // RothPlanInputs note). It is NOT part of
  // taxableSoldForSpending — that field stays the gain-priced
  // Taxable sales for spending — the cash share sold nothing
  // and realized no gain.
  cashSpend: number;
  rothDraw: number;
  // HSA DRAW (Engine Review C9, Build 4 — W2-D1): the HSA
  // amount applied to the year's tax bill — the last-resort
  // leg of the settlement's tax-payment debit chain
  // (Taxable → Pre-tax → Roth → HSA). A source: it is money
  // actually applied to the bill. $0 in every year whose
  // earlier legs cover the bill (every solvent year). The
  // distribution is ordinary income (see the detail's
  // hsaTaxDebit) and, before 65, carries the §223(f)(4)
  // 20% additional tax — priced by the gross-up inside the
  // leg, scored inside the federalTax need beside it
  // (federalTax carries federal + penalty, penalty carrying
  // the additional tax), so the funding identity still foots
  // exactly. The HSA is never drawn for spending — this
  // field is tax-bill debits only.
  hsaDraw: number;
  salarySurplus: number;
  conversion: number;
  harvestSold: number;
  // UNPAID TAX (round-5 fix 1): the part of the year's priced
  // tax bill (federal + state + penalty + IRMAA, as settled)
  // that no balance could pay — the debit chain (Taxable →
  // Pre-tax → Roth → HSA, Engine Review C9 Build 4) ran out
  // of money with a remainder still owed. It is NOT a source and NOT a need: the needs above
  // carry the full assessed tax, the sources carry only what
  // was actually applied, and this line reconciles them:
  // sources + spendShortfall + unpaidTax = needs. $0 in every
  // year whose balances cover the bill. Before this field
  // existed the remainder was silently discarded and the
  // year's funding appeared complete.
  unpaidTax: number;
  // SPEND SHORTFALL (FIX 3): the year's unfunded spending —
  // the spending need left over after cash income, the tax
  // channels' prior claim on balances, the spend-from-cash
  // sleeve, and the draw-order draws, measured on the final
  // (kept) settlement: spendNeed minus everything the
  // settlement actually applied to spending. Spending only:
  // a tax bill the balances could not pay is a different
  // quantity and is NOT in this figure. $0 whenever the
  // year's spending is fully funded. It is not a source —
  // the sources above carry only amounts actually applied.
  spendShortfall: number;
};

export type RothYear = {
  year: number;
  agePrimary: number;
  ageSpouse: number | null;
  conversion: number; // total conversion income priced this year
  // Year 1 only: the part of `conversion` the user had already
  // converted before the plan ran. It is priced as income but
  // does NOT move between buckets (starting balances already
  // reflect it); conversion − conversionAlready is what moved.
  conversionAlready: number;
  rmd: number;
  ssBenefits: number;
  // Gain harvested into the 0% capital-gains space after the
  // year's draws and conversions settled (the strategy's
  // gainsHarvest toggle); $0 when the toggle is off, the basis
  // is blank, or no 0% space / unrealized gain was left.
  gainsHarvested: number;
  ssPctTaxed: number; // % of benefits taxed (0 when no benefits)
  agi: number;
  magi: number;
  acaMagi: number;
  // Final priced taxable income for the year — exposed so the
  // optimizer's ceiling-respect check (and its fixtures) can
  // verify a settled year against the bracket / 0%-gains caps it
  // was filled under, which are taxable-income caps.
  taxableIncome: number;
  // Whether ACA marketplace pricing was in scope this year (at
  // or after the retirement year, someone under 65) — the same
  // scope the bunching alternation and the ACA cliff check use.
  acaActive: boolean;
  bracketPct: number;
  federalTax: number;
  stateTax: number;
  penalty: number;
  // Education credits (T6): the year's refundable American
  // Opportunity Credit portion — money the household
  // receives even past a $0 tax bill. It is NOT netted
  // into federalTax above (the nonrefundable portion is);
  // the plan score credits it in the identity alongside
  // the ACA premium credit (see netCostBreakdown in
  // rothOptimizer.ts), exactly as acaCreditKept is
  // credited there. $0 in every year with no entered
  // education expenses.
  educationRefundable: number;
  // Alternative minimum tax (T7): the year's AMT owed —
  // the excess of the year's tentative minimum tax over
  // its regular tax (see detail.amti / amtExemption /
  // amtTentativeTax for the priced position). It is
  // already inside federalTax above — this line names
  // the component, exactly as detail.amtOwed does. $0 in
  // every year with no AMT exposure.
  amtOwed: number;
  effectiveMarginalPct: number | null; // on the conversion; null when no conversion
  irmaaTierSet: number;
  irmaaPaid: number;
  // LOOKBACK AVAILABILITY (Engine Review 6, E6-S1): whether
  // the IRMAA surcharge for this year is KNOWN — false
  // exactly when someone is on Medicare this year and no
  // MAGI + filing status is recorded for the lookback year
  // (year − 2). When false, irmaaPaid is $0 and that $0 is
  // UNKNOWN, not a computed $0 surcharge (see detail.irmaa
  // .lookbackAvailable / .surchargeKnown for the record).
  irmaaSurchargeKnown: boolean;
  // The year's ACA premium credit kept: the benchmark-based
  // credit priced on the year's final ACA MAGI, capped at
  // the year's entered marketplace premium when the health
  // premium term prices one (R3-M2 — the enrollment cap the
  // year's funding and the single-year filing settlement
  // already applied; see the assignment in simulateRothPlan).
  // Uncapped when no premium is entered for the year.
  acaCreditKept: number;
  acaPriced: boolean;
  // Health premium term (build v208): the year's GROSS
  // health premium (the entered marketplace premium for the
  // year's marketplace tier — or the benchmark fallback —
  // plus the Medicare base premium for the year's persons
  // on Medicare) and the year's NET health premium actually
  // funded (gross less the settlement's priced premium
  // credit, the credit capped at the marketplace gross;
  // the Medicare part is never reduced). Both $0 in every
  // year of a plan that does not enter the term, and in
  // pre-retirement years of one that does.
  healthPremiumGross: number;
  healthPremiumNet: number;
  // Priced under 138% FPL: at that income, coverage routes to
  // Medicaid rather than a marketplace plan in most states — the
  // priced credit is flagged, not presented as a marketplace
  // result (flag-only; no Medicaid modeling).
  acaUnder138: boolean;
  // ELIGIBILITY (Engine Review 6, E6-S2): the year's ACA MAGI
  // is under 100% FPL, so the credit is $0 under the standard
  // §36B income test — see detail.aca.eligibilityNote for the
  // reason. False when the year prices no credit at all.
  acaBelow100Fpl: boolean;
  // EARLY-WITHDRAWAL ELIGIBILITY UNKNOWN (Engine Review C9,
  // Build 1): true exactly when this year priced a pre-59½
  // pre-tax spending draw from an owner whose Rule-of-55
  // eligibility inputs were unanswered (no eligible balance
  // entered for that owner) — so the $0 penalty the year shows
  // on that draw is UNKNOWN, not a computed $0. False when
  // every pre-59½ pre-tax draw this year was priced with the
  // eligibility answered (penalty priced on the ineligible
  // share, $0 only where the eligible balance sheltered it),
  // and false in every year with no pre-59½ pre-tax draw.
  // The conversion-withholding penalty DOES consult
  // eligibility (C9 Build 1 fix 1 — MUST 2): the withheld
  // distribution shelters up to the conversion's eligible
  // share (§72(t)(2)(A)(v)), so on answered-eligible
  // conversions the penalty is $0 where the share covers the
  // withholding and prices only on the ineligible remainder.
  // It never sets this flag — the flag is about the spending
  // draw only.
  earlyWithdrawalEligibilityUnknown: boolean;
  // ROTH BASIS UNKNOWN (Engine Review C9, Build 2 — W3):
  // true exactly when this year priced a Roth draw while
  // the drawing owner's Roth composition was unentered
  // (contributions and/or lots absent) — so the $0 income
  // and $0 penalty the year shows on that draw are UNKNOWN,
  // not computed. False when every Roth draw this year was
  // priced with the composition answered (income + penalty
  // priced on the dollars the ledger could attribute, $0
  // only where the ledger's contributions / mature lots /
  // qualified earnings sheltered them), and false in every
  // year with no Roth draw. A conversion lot the march
  // itself created is always known, so a same-year
  // conversion withdrawn the same year prices its penalty
  // (never flagged). Distinct from
  // earlyWithdrawalEligibilityUnknown, which is about the
  // pre-tax draw's Rule-of-55 eligibility.
  rothBasisUnknown: boolean;
  // ROTH EARNINGS INCOME (Engine Review C9, Build 2 —
  // W3): the dollars of Roth earnings this year priced as
  // ordinary income — the non-qualified earnings portion of
  // the year's Roth draws, including the earnings priced by
  // the harvest's tax-debit legs and the settlement's
  // feedback rounds. $0 in a qualified or basis-covered
  // year. It is already INSIDE the year's AGI / MAGI /
  // ACA MAGI (it rides the extra-income channel through the
  // settlement's reprice rounds, exactly like a pre-tax
  // draw's income); this field only NAMES the Roth part so
  // the detail's income pieces still sum to AGI. Display
  // only — no priced total is derived from it.
  rothEarningsIncome: number;
  pretaxEnd: number;
  // Per-spouse pre-tax ending balances (Part 1). Their sum is
  // pretaxEnd. From the year AFTER a death the deceased's side
  // is $0 — the combined balance sits on the survivor's side;
  // in the death year itself each side still ends on its own
  // balance (the deceased's own RMD taken, remainder intact).
  pretaxPrimaryEnd: number;
  pretaxSpouseEnd: number;
  // The filing status priced this year, and the survivor
  // markers: isDeathYear (the death year itself — still MFJ)
  // and isSurvivorYear (after it — Single, survivor alone).
  filingStatus: FilingStatus;
  isDeathYear: boolean;
  isSurvivorYear: boolean;
  rothEnd: number;
  taxableEnd: number;
  hsaEnd: number;
  // FIVE-YEAR CLOCK YEAR (Engine Review C9, Build 2 — W3):
  // the calendar year the earliest conversion lot's
  // 5-taxable-year period ends (lot year + 5) — the year
  // after which a withdrawal of that lot is no longer
  // subject to the §72(t) 10% recapture — derived from the
  // ledger, per owner (the earlier of the two owners'
  // earliest lots the kept settlement's ledgers held before
  // any debit, so a lot converted and withdrawn in the same
  // year still names its clock year). Null when no
  // conversion lot was held this year. When the opening
  // lots were never entered (basis unknown), the legacy
  // derivation stands in — a year with a conversion prices
  // year + 5, otherwise null — so the landing stays
  // bit-identical on unknown-basis plans and this display
  // field never changes a priced figure. Display only — no
  // total anywhere is derived from it.
  fiveYearClockYear: number | null;
  warnings: RothYearWarning[];
  // "Show the math" drill-down: the engine's own intermediates
  // for this row (see RothYearDetail). Display only — no total
  // anywhere is derived from it.
  detail: RothYearDetail;
  // Year-funding ledger (see RothYearFunding): the settled
  // year's needs and funding sources, captured from the
  // settlement internals. Display only — no priced total
  // anywhere is derived from it.
  funding: RothYearFunding;
  // SPEND SHORTFALL (FIX 3): the year's unfunded spending in
  // dollars — the spending need left after cash income, the
  // tax channels' prior claim on balances, the spend-from-
  // cash sleeve, and the draw-order draws, measured on the
  // final settlement (the kept round's residual spendDeficit;
  // the same figure as funding.spendShortfall). Spending
  // only — unpaid tax is a different quantity and is not
  // included. $0 whenever the year's spending is fully
  // funded. Display only — no priced total is derived from it.
  spendShortfall: number;
  // UNPAID TAX (round-5 fix 1): the year's priced tax the
  // balances could not pay, in dollars — the remainder of the
  // settlement's debit chain (and of the harvest's own tax
  // delta chain) after Taxable, Pre-tax, and Roth were all
  // exhausted (the same figure as funding.unpaidTax). The
  // assessed tax fields above (federalTax / stateTax /
  // penalty / irmaaPaid) carry the full liability whether or
  // not it was paid; this line is the part that was NOT paid,
  // so no funding or solvency surface has to claim it was.
  // $0 in every year whose balances cover the bill. Display
  // only — no priced total is derived from it.
  unpaidTax: number;
  // SETTLEMENT CONVERGENCE surfacing (LOW-1): whether the
  // year's kept settlement was an exact fixed point of the
  // settlement iteration — the feedback pair it assumed
  // (feedback gains / pre-tax) equals the pair its own debits
  // created — and, when it was not, the kept round's residual
  // mismatch per component in integer cents (both 0 when
  // converged). A non-converged year was priced from the
  // iteration's best iterated state, not an exact fixed
  // point. Observability only — no priced figure is derived
  // from these.
  // (Engine Review C3, C3-S1): the mismatch carries a THIRD
  // component, acaCredit — the kept settlement's ACA credit
  // feedback residual, |created credit − assumed credit| in
  // integer cents. The credit iteration can fail while the
  // gains / pre-tax iteration converges, so a year could
  // report settlementConverged false with {gains: 0,
  // pretax: 0} and no stated discrepancy; the ACA component
  // names it (0 when the credit iteration converged or never
  // engaged). The residual is computed from the kept
  // settlement object itself at selection time — never
  // re-derived from the year's reported post-harvest credit
  // (acaCreditKept), which the harvest can move after the
  // settlement. settlementRounds / settlementPasses count
  // the inner gains/pre-tax rounds and outer credit passes
  // the kept settlement took; settlementStopReason /
  // settlementInnerStopReason name why each level stopped
  // ("converged", "repeated-assumption" for a repeated
  // assumed value — a cycle — or "iteration-limit").
  settlementConverged: boolean;
  settlementMismatchCents: { gains: number; pretax: number; roth: number; hsa: number; acaCredit: number };
  settlementRounds: number;
  settlementPasses: number;
  settlementStopReason: "converged" | "repeated-assumption" | "iteration-limit";
  settlementInnerStopReason: "converged" | "repeated-assumption" | "iteration-limit";
  // CEILING BREACHED (round-7 R7-4): true when the year
  // carries a switched-on ceiling and the FINAL priced
  // figures still exceed it after the settlement reduced the
  // conversion as far as $0 — the breach comes from the
  // year's draws / mandatory income alone, which no fill can
  // fix, so it is disclosed rather than silently shipped.
  // False when no ceiling is switched on or the year
  // complies. Distinct from settlementConverged, which says
  // only that the settlement iteration reached an exact
  // fixed point — never that the year respects its ceilings.
  ceilingBreached: boolean;
  // HARVEST TAX-DELTA DIAGNOSTIC (core engine review
  // 2026-11-21, S-2): the gain harvest's tax delta is paid
  // through its own fixed point (the payment legs' income
  // re-prices the delta). harvestTaxResidualCents is the
  // SIGNED residual of the committed round in integer
  // cents: the priced delta (the tax the committed pricing
  // carries) minus the assumed delta the debit chain paid
  // against. Positive = priced tax the chain underpaid;
  // negative = the chain overpaid. harvestTaxConverged is
  // true when |residual| ≤ 1¢ (the iteration's own
  // tolerance) — including years with no harvest or no
  // positive tax delta, where the residual is 0 by
  // construction. harvestTaxIterations counts the priced
  // rounds; harvestTaxStopReason names why the iteration
  // stopped ("converged", "repeated-delta" for a cycle,
  // "iteration-limit", or "no-tax-delta" when no positive
  // delta ever entered the iteration). A residual beyond
  // the 1¢ tolerance is settled, never discarded: a
  // positive one joins the year's unpaid tax and a
  // negative one offsets the chain's unpaid remainder,
  // refunding any excess into Taxable (see
  // harvestResidualSettlement).
  harvestTaxResidualCents: number;
  harvestTaxConverged: boolean;
  harvestTaxIterations: number;
  harvestTaxStopReason:
    | "converged"
    | "repeated-delta"
    | "iteration-limit"
    | "no-tax-delta";
};

export type RothPlanResult = {
  years: RothYear[];
  lifetimeFederalTax: number;
  lifetimeStateTax: number;
  lifetimePenalty: number;
  lifetimeIrmaa: number;
  lifetimeAcaKept: number;
  // LOOKBACK + ELIGIBILITY SUMMARIES (Engine Review 6):
  // premium years whose IRMAA surcharge is UNKNOWN (someone
  // on Medicare, no lookback entry for year − 2 — the $0 in
  // those years is not a computed $0, and lifetimeIrmaa
  // excludes the unknown amounts), and ACA-priced years whose
  // MAGI is under 100% FPL (credit $0 under the standard
  // §36B income test). Both empty on a plan with complete
  // lookbacks and no below-100% year. Display only — no
  // score or ranking reads them.
  irmaaLookbackMissingYears: number[];
  acaBelow100FplYears: number[];
  // CLIFF-CAP INOPERATIVE YEARS (Engine Review C9, Build 5
  // NICEs — W5 §3/§6, display only): the ACA years where the
  // cliff cap cannot defend the cliff because mandatory income
  // alone breaches it — the cap is on, the year is ACA-active,
  // and the settled year still sits over the cliff with both
  // of the cap's levers exhausted (conversion $0 and pre-tax
  // spending draw $0), so no draw cap can land the year and
  // the credit is $0. Read off the priced march's own rows,
  // never re-derived. Empty on a plan with no cliff cap, or
  // where the cap defends every ACA year. Display only — no
  // score or ranking reads it.
  cliffCapInoperativeYears: number[];
  // EARLY-WITHDRAWAL UNKNOWN YEARS (Engine Review C9,
  // Build 1): the years whose pre-59½ pre-tax spending draw
  // was priced while the drawing owner's Rule-of-55
  // eligibility was unanswered — the $0 penalty in those
  // years is unknown, not computed (see RothYear
  // .earlyWithdrawalEligibilityUnknown). Empty on a plan
  // with no pre-59½ pre-tax draw, or with eligibility
  // answered for every drawing owner. Display only — no
  // score or ranking reads it.
  earlyWithdrawalUnknownYears: number[];
  // ROTH BASIS UNKNOWN YEARS (Engine Review C9, Build 2 —
  // W3): the years whose Roth draw was priced while the
  // drawing owner's Roth composition was unentered — the $0
  // income and $0 penalty in those years are unknown, not
  // computed (see RothYear .rothBasisUnknown). Empty on a
  // plan with no Roth draw, or with the composition
  // answered for every drawing owner. Display only — no
  // score or ranking reads it.
  rothBasisUnknownYears: number[];
  // Lifetime education credits (T6): the sum of the years'
  // refundable AOTC portions (see RothYear
  // .educationRefundable). The nonrefundable portions are
  // already inside lifetimeFederalTax — they reduced the
  // years' tax bills directly — so only the refundable
  // portion needs its own lifetime line for the score
  // identity to credit. $0 for any plan with no entered
  // education expenses. Every dollar on this line also lands
  // in a balance (Build D): a year's refundable portion is
  // deposited into the taxable pool at 100% basis at the
  // start of the FOLLOWING year (the return is filed the
  // next spring), and a FINAL year's portion is added to the
  // ending taxable balance — so the ending balances carry
  // the full lifetime figure the score credits.
  lifetimeEducationRefundable: number;
  // Lifetime AMT (T7): the sum of the years' AMT owed.
  // Unlike the refundable education credit above, this
  // amount is ALREADY inside lifetimeFederalTax — the
  // years' AMT raised their federal tax bills directly —
  // so this line exists only to name the component of
  // the lifetime federal total, never to be credited or
  // charged a second time in any score. $0 for any plan
  // whose tentative minimum tax never exceeds its
  // regular tax.
  lifetimeAmt: number;
  // Lifetime UNPAID TAX (round-5 fix 1): the sum of the years'
  // unpaidTax — priced tax no balance could pay. The lifetime
  // tax totals above carry the full assessed liability; this
  // is the part of it that was never actually paid out of the
  // accounts. $0 for any plan whose balances always cover the
  // bill. Display only — no score or ranking uses it.
  lifetimeUnpaidTax: number;
  // Lifetime Social Security collected: the sum of the
  // benefits actually paid year by year (each year's
  // ssBenefits — primary + spouse while both are alive, only
  // the larger continuing benefit in survivor years), on the
  // same nominal basis as the other lifetime totals above.
  // Display only — no score or ranking uses it.
  lifetimeSsCollected: number;
  // Lifetime health premiums (build v208): the sums of the
  // years' healthPremiumGross / healthPremiumNet. The score
  // adds the GROSS figure and subtracts the ACA credit it
  // already carries, so its net premium effect is the NET
  // figure — the carried credit (lifetimeAcaKept) is each
  // year's credit capped at that year's entered marketplace
  // premium (R3-M2), so gross − credit = net year by year
  // up to the documented harvest gap on the funded net.
  // Both $0 for any plan that does not enter the
  // health premium term.
  lifetimeHealthPremiumGross: number;
  lifetimeHealthPremiumNet: number;
  endingPretax: number;
  endingRoth: number;
  endingTaxable: number;
  endingHsa: number;
  endingAfterTaxWealth: number;
};

// Flexible spending (guardrail): the year's effective
// spending need, given the PRIOR simulated year's applied
// return. Pure — exported so the accuracy fixtures can pin it
// directly.
// · flexCutPct absent / null / ≤ 0 → OFF: return baseSpending
//   verbatim, for every other argument.
// · priorYearReturnPct null (no prior simulated year) →
//   baseSpending: the first simulated year is never cut.
// · priorYearReturnPct ≥ 0 → baseSpending: a flat or positive
//   year does not trigger (0% exactly is not a bad year).
// · priorYearReturnPct < 0 (strictly) → the year is cut: the
//   effective cut is min(flexCutPct, 100 − floor) with
//   floor = flexFloorPct ?? 80; if that cut is ≤ 0 (floor ≥
//   100) return baseSpending, else return
//   baseSpending × (1 − cut / 100) — always computed from the
//   BASE need, never from a prior year's cut need, so
//   consecutive down years produce the same single cut and
//   never a deeper one, and spending restores to full in the
//   first year after a non-negative year.
export function flexSpendingNeed(
  baseSpending: number,
  priorYearReturnPct: number | null,
  flexCutPct?: number | null,
  flexFloorPct?: number | null,
): number {
  if (flexCutPct == null || flexCutPct <= 0) return baseSpending;
  if (priorYearReturnPct == null) return baseSpending;
  if (priorYearReturnPct >= 0) return baseSpending;
  const floor = flexFloorPct ?? 80;
  const cut = Math.min(flexCutPct, 100 - floor);
  if (cut <= 0) return baseSpending;
  return baseSpending * (1 - cut / 100);
}

/* The engine's effective starting spend-from-cash sleeve, in
   dollars (R4-3, finding F7). ONE derivation, TWO callers:
   simulateRothPlan prices with it, and the compute
   effectiveInputs echoes (actions.ts) report it — so the echoed
   sleeve is the priced sleeve BY CONSTRUCTION, in every mode:
   tiers-derived, pool-capped, or $0 when spendFromCashPct is
   blank / 0. The tiers branch recomputes the cash tier's
   balance from the same share normalization the tier-state
   construction applies (max(0, sharePct) over the share total
   × taxableStart) rather than reading built tier state, so the
   echo path needs no simulation run. The drift guard is that
   the engine itself calls this helper for its own sleeve — a
   future normalization edit changes it in the one place both
   consumers use for the sleeve (the tier-state construction
   for sales is a separate consumer, pinned by its own
   fixtures). The cash tier is the FIRST tier whose clamped
   basis pct is ≥ 100 (the engine's cashTierClaimed
   discipline), and the tiers branch applies only under the
   engine's own tiersActive condition — basis not blank AND a
   non-empty tier list: with a blank basis the engine builds no
   tier state and the single-pool formula prices, so the
   helper does too. Arithmetic order matches the engine's
   original inline code exactly: share first, then
   taxableStart × share. */
export function deriveSpendFromCashSleeveStartDollars(
  inputs: RothPlanInputs,
): number {
  const pctRaw = inputs.spendFromCashPct ?? null;
  const pct = pctRaw == null ? 0 : Math.min(100, Math.max(0, pctRaw));
  if (pct <= 0) return 0;
  // LEDGER FIRST (Engine Review core 2026-11-21, Build 1):
  // when the march carries an exact dollar tier ledger, the
  // sleeve IS the cash tier's balance in that ledger — the
  // flag identifies it (a cash tier's basis ratio decays
  // below 100% as its balance grows, so the ratio rule below
  // cannot re-identify it after a growth year), with the
  // ratio rule as the fallback for a flag-less ledger. The
  // percentage tiers are stale by construction on a
  // re-anchored march (they describe the plan's opening
  // pool), so deriving from them here would double-spend
  // or lose the sleeve. The branch is also gated on a
  // non-blank basis (NICE-A1, fix round), matching the
  // engine's own tiersActive condition — a blank-basis plan
  // builds no tier state, so a hand-built ledger must not
  // price a sleeve the march never sees.
  if (Array.isArray(inputs.taxableTierLedger) && inputs.taxableTierLedger.length > 0 && inputs.taxableBasisBlank !== true) {
    const flagged = inputs.taxableTierLedger.find((t) => t.cash === true);
    if (flagged != null) return Math.min(Math.max(0, flagged.bal), Math.max(0, inputs.taxableStart));
    for (const t of inputs.taxableTierLedger) {
      if (t.bal > 0 && t.basis >= t.bal) return Math.min(Math.max(0, t.bal), Math.max(0, inputs.taxableStart));
    }
    return 0;
  }
  const tiersActive =
    inputs.taxableBasisBlank !== true &&
    Array.isArray(inputs.taxableTiers) &&
    inputs.taxableTiers.length > 0;
  if (tiersActive && Array.isArray(inputs.taxableTiers)) {
    const rawTiers = inputs.taxableTiers;
    const shareTotal = rawTiers.reduce(
      (s, t) => s + Math.max(0, t.sharePct),
      0,
    );
    for (const t of rawTiers) {
      const basisPctClampedTier = Math.min(100, Math.max(0, t.basisPct));
      if (basisPctClampedTier >= 100) {
        const share =
          shareTotal > 0 ? Math.max(0, t.sharePct) / shareTotal : 0;
        return Math.max(0, inputs.taxableStart * share);
      }
    }
    return 0;
  }
  return Math.min(
    Math.max(0, inputs.spendFromCashSleeveStart ?? 0),
    Math.max(0, inputs.taxableStart),
  );
}

/* The embedded net premium a plan's annualSpending carries
   (see the acaEmbeddedNetPremium field note): the net premium
   of the plan's FIRST ACA-active year with a benchmark,
   priced at that year's cliff (400% FPL) — the contribution
   the household is expected to make toward the benchmark
   plan at the top of the credit range (benchmark − the
   credit priced at MAGI exactly at the cliff). The reference
   is a property of the plan (its first marketplace year's
   household configuration and benchmark), never of a
   strategy: every candidate for the plan reconciles against
   this same amount. Returns null when the march has no
   ACA-active year with a benchmark (nobody is ever on the
   marketplace in scope, or no benchmark is entered) — the
   reconciliation then never engages and the plan prices
   bit-identically to before. The ACA scope / household /
   benchmark selection below mirrors the year loop's own
   expressions term for term, so the reference year is the
   first year the loop itself would price a credit for. */
export function acaEmbeddedNetPremiumFor(
  inputs: RothPlanInputs,
): number | null {
  const spouseAcaEndAge = inputs.acaSpouseEndAge ?? 65;
  // The death year, narrowed: the null test is stated here — not
  // via survOn — so the checker sees the proof without a cast.
  // survOn is exactly "the death year is known".
  const survDeathYear =
    inputs.survivorEnabled === true && inputs.survivorDeathYear != null
      ? inputs.survivorDeathYear
      : null;
  const survOn = survDeathYear != null;
  const survWho = inputs.survivorWho ?? "primary";
  const retirementYear = inputs.birthYearPrimary + inputs.retirementAge;
  for (
    let year = inputs.startYear;
    year - inputs.birthYearPrimary <= inputs.endAgePrimary;
    year++
  ) {
    const age = year - inputs.birthYearPrimary;
    const spouseAge =
      inputs.birthYearSpouse != null ? year - inputs.birthYearSpouse : null;
    const isSurvivorYear =
      survOn && survDeathYear != null && year > survDeathYear;
    const inAcaScope = year >= retirementYear;
    const primaryOnAca =
      inAcaScope && age < 65 && !(isSurvivorYear && survWho === "primary");
    const spouseOnAca =
      inAcaScope &&
      spouseAge != null &&
      spouseAge < spouseAcaEndAge &&
      !(isSurvivorYear && survWho === "spouse");
    const acaActive = primaryOnAca || spouseOnAca;
    if (!acaActive) continue;
    const householdSize = isSurvivorYear
      ? 1
      : acaHouseholdSizeForYear(
          inputs.acaHouseholdSize,
          inputs.acaHouseholdSchedule,
          year,
        );
    const benchmark =
      primaryOnAca && spouseOnAca
        ? householdSize >= 3 && inputs.acaBenchmarkFamily != null
          ? inputs.acaBenchmarkFamily
          : inputs.acaBenchmarkCouple
        : inputs.acaBenchmarkSingle;
    if (benchmark == null) continue;
    const cliff = 4 * fplFor(householdSize, year - 1);
    const credit = acaCreditFor({
      magi: cliff,
      householdSize,
      coverageYear: year,
      benchmarkAnnual: benchmark,
      projected: true,
    }).credit;
    return r2(Math.max(0, benchmark - credit));
  }
  return null;
}

export function simulateRothPlan(
  inputs: RothPlanInputs,
  strategy: RothStrategy,
  // Optional per-year real-return series (percents), indexed by
  // year − inputs.startYear — the market-uncertainty check's
  // varied return paths. When the series has a value for a year,
  // that year's end-of-year growth uses it (factor = 1 + pct/100,
  // floored at 0 — a −100% year wipes a balance, worse is
  // impossible); when the series is absent or has no value for
  // the year, growth is exactly the constant expected-return
  // expression, so a run with no series is bit-identical to the
  // pre-series engine.
  returnSeriesPct?: readonly number[],
  // Optimizer-internal pricing passes leanDetail: the per-year
  // warning texts and the fill-cap assembly (including its extra
  // "next step" pricing) are display-only — nothing there feeds
  // any total — and the exhaustive search prices thousands of
  // candidates whose year rows are never displayed (a surfaced
  // winner is always re-priced through the full path for its
  // year table). Lean rows carry empty warnings and no fill
  // caps or bound label; every number is identical.
  opts?: {
    leanDetail?: boolean;
    // Plan-year detail seam (engine-access build): when set to a
    // calendar year, that ONE year's conversion is forced to $0 —
    // the fill is skipped and even the already-converted amount
    // prices as $0 — while every other year prices exactly as
    // usual. The with/without two-pricing behind the plan-year
    // detail action (and its fixtures) is the plain run versus
    // this run, so the decomposition is engine output, never a
    // derivation. Absent / null = no forcing, and the run is
    // bit-identical to before.
    forceZeroConversionYear?: number | null;
  },
): RothPlanResult {
  const leanDetail = opts?.leanDetail === true;
  const years: RothYear[] = [];
  // Per-spouse pre-tax balances. `pretax` in the old engine is
  // now pretaxP + pretaxS everywhere a household total is
  // needed; with the spouse's balance $0 and the survivor
  // scenario off, every figure is the old engine's, exactly.
  let pretaxP = inputs.pretaxStart;
  let pretaxS = inputs.pretaxSpouseStart ?? 0;
  // RULE-OF-55-ELIGIBLE SUB-LEDGER (Engine Review C9, Build 1):
  // per owner, the eligible dollars still sitting in the
  // pre-tax pool. null = eligibility UNANSWERED for that owner
  // (no eligible balance entered) — no ledger is tracked and
  // pre-59½ draws from that owner price $0 penalty with the
  // unknown flag set. A number (including 0) = answered: the
  // ledger starts at the entered balance clamped to [0, the
  // owner's starting balance], drifts with growth/draws exactly
  // like the pool it sits in (every pre-tax outflow — RMD,
  // conversion, tax-payment debit, spending draw — consumes the
  // eligible dollars FIRST within that owner's outflow, so the
  // ledger is the eligible remainder at every point), and is
  // never larger than the pool. The separation-age gate is
  // applied at DRAW time (see shelterEligible below), never by
  // shrinking the ledger: the ledger tracks the dollars, the
  // gate decides whether this year's draw may shelter in them.
  let eligP: number | null =
    inputs.pretax401kEligiblePrimary == null
      ? null
      : Math.min(Math.max(0, inputs.pretax401kEligiblePrimary), Math.max(0, pretaxP));
  let eligS: number | null =
    inputs.pretax401kEligibleSpouse == null
      ? null
      : Math.min(Math.max(0, inputs.pretax401kEligibleSpouse), Math.max(0, pretaxS));
  // Survivor scenario state: the two balances combine on the
  // survivor's side only once the death year has PASSED (the
  // deceased's side goes to $0 and stays there). Through the
  // death year itself the balances stay separate, so the
  // deceased's own final RMD is still taken that year — from
  // their own balance, on their own clock and table, exactly
  // as if they had lived it (see the RMD step below).
  // The death year, narrowed: the null test is stated here — not
  // via survOn — so the checker sees the proof without a cast.
  // survOn is exactly "the death year is known".
  const survDeathYear =
    inputs.survivorEnabled === true && inputs.survivorDeathYear != null
      ? inputs.survivorDeathYear
      : null;
  const survOn = survDeathYear != null;
  const survWho = inputs.survivorWho ?? "primary";
  let survCombined = false;
  let roth = inputs.rothStart;
  // ROTH LEDGERS (Engine Review C9, Build 2 — W3): per owner
  // (primary / spouse) and per account (Roth IRA / designated
  // Roth employer plan), each with its own ordering ledger
  // (contributions, conversion lots FIFO, residual earnings)
  // and its own 5-year clock. The account split resolves
  // from the new inputs with the rothStart fallback (see the
  // input fields' notes): iraTotal = rothIraStart ?? max(0,
  // rothStart − employerTotal); employerTotal =
  // rothEmployerStart ?? 0. The spouse's share of each
  // account is her entered share; the primary holds the
  // remainder, floored at $0. The entered contribution basis
  // per owner splits across that owner's two accounts in
  // proportion to their starting balances. The ledgers'
  // balances always sum to `roth` (the household total) —
  // every Roth debit in the year goes through the ledgers,
  // and the growth/commit step at year end grows the ledger
  // balances, never a separate scalar.
  const rothIraTotal =
    inputs.rothIraStart ?? Math.max(0, inputs.rothStart - (inputs.rothEmployerStart ?? 0));
  const rothEmployerTotal = inputs.rothEmployerStart ?? 0;
  const rothIraSpouse = Math.min(
    Math.max(0, inputs.rothIraStartSpouse ?? 0),
    Math.max(0, rothIraTotal),
  );
  const rothEmployerSpouse = Math.min(
    Math.max(0, inputs.rothEmployerStartSpouse ?? 0),
    Math.max(0, rothEmployerTotal),
  );
  // Per-account override (fix round 2 — SHOULD-C2-2): when
  // both per-account values for an owner are defined, they
  // ARE the split (each null = that account's basis
  // unentered); otherwise the owner's total splits by
  // starting balances as before. The override is what lets
  // a re-anchored march resume from the true post-draw
  // split instead of re-deriving it from balances.
  const rothBasisSplitP =
    inputs.rothContributionBasisIraPrimary !== undefined &&
    inputs.rothContributionBasisEmployerPrimary !== undefined
      ? {
          ira: inputs.rothContributionBasisIraPrimary,
          employer: inputs.rothContributionBasisEmployerPrimary,
        }
      : splitRothBasisAcrossAccounts(
          inputs.rothContributionBasisPrimary,
          Math.max(0, rothIraTotal - rothIraSpouse),
          Math.max(0, rothEmployerTotal - rothEmployerSpouse),
        );
  const rothBasisSplitS =
    inputs.rothContributionBasisIraSpouse !== undefined &&
    inputs.rothContributionBasisEmployerSpouse !== undefined
      ? {
          ira: inputs.rothContributionBasisIraSpouse,
          employer: inputs.rothContributionBasisEmployerSpouse,
        }
      : splitRothBasisAcrossAccounts(
          inputs.rothContributionBasisSpouse,
          rothIraSpouse,
          rothEmployerSpouse,
        );
  let rothLedP: RothOwnerLedger = {
    ira: initRothAccountLedger(
      Math.max(0, rothIraTotal - rothIraSpouse),
      rothBasisSplitP.ira,
      inputs.rothConversionLotsPrimary,
      inputs.firstRothYearPrimary,
    ),
    employer: initRothAccountLedger(
      Math.max(0, rothEmployerTotal - rothEmployerSpouse),
      rothBasisSplitP.employer,
      // The employer ledger holds NO conversion lots (entered
      // lots attach to the Roth IRA ledger — conversions land
      // there), so its lot list is entered-empty, never
      // unentered: with the contributions entered, the ledger
      // is known and its earnings price on the designated
      // clock. Passing null here would leave the ledger
      // permanently unknown whatever the caller entered.
      [],
      inputs.firstDesignatedRothYearPrimary,
    ),
  };
  let rothLedS: RothOwnerLedger = {
    ira: initRothAccountLedger(
      rothIraSpouse,
      rothBasisSplitS.ira,
      inputs.rothConversionLotsSpouse,
      inputs.firstRothYearSpouse,
    ),
    employer: initRothAccountLedger(
      rothEmployerSpouse,
      rothBasisSplitS.employer,
      // As above: the employer ledger's lot list is
      // entered-empty, never unentered.
      [],
      inputs.firstDesignatedRothYearSpouse,
    ),
  };
  // The employer ledger holds NO conversion lots (entered
  // lots attach to the Roth IRA ledger — conversions land
  // there); its own first year is the designated Roth clock.
  let taxable = inputs.taxableStart;
  let hsa = inputs.hsaStart;
  // IRMAA LOOKBACK RECORD (Build E): each priced year's
  // MAGI together with the filing status that year was
  // priced under (its effective status — the plan's own
  // status, or "single" in a survivor year). A premium
  // year's surcharge is graded from the entry for year − 2
  // on THAT entry's status (SSA POMS HI 01101.010 /
  // HI 01101.020; 20 CFR 418.1135), never on the premium
  // year's own status. Seeded with the plan's
  // irmaaLookbackSeed — the work years priced before the
  // march starts (the work-years roll) — so the march's
  // first premium years read real work-year lookbacks; a
  // year the march prices itself overwrites any seed entry
  // for the same year as it settles (see the record write
  // at the end of the year loop).
  const lookbackByYear = new Map<number, IrmaaLookbackSeedEntry>();
  for (const seed of inputs.irmaaLookbackSeed ?? []) {
    lookbackByYear.set(seed.year, {
      year: seed.year,
      magi: seed.magi,
      filingStatus: seed.filingStatus,
    });
  }
  // RETURN FLOOR (round-5 fix 3): the deterministic factor is
  // floored at 0 exactly like the return-series factor below
  // (a −100% year wipes a balance; worse is impossible). Before
  // this floor, an expectedReturnPct below −100 produced a
  // NEGATIVE factor and the settlement grew balances below
  // zero with no shortfall marker — the series path already
  // floored, so the two paths disagreed on the same event.
  // The floor is a no-op for every return above −100.
  // ACA PREMIUM RECONCILIATION (build v135): the net
  // premium annualSpending embeds, separated out once for the
  // whole march (see the input field's note). Null = the plan
  // separates no premium out and every year funds
  // annualSpending verbatim, bit-identical to before.
  const premiumEmbeddedDollars =
    inputs.acaEmbeddedNetPremium != null &&
    Number.isFinite(inputs.acaEmbeddedNetPremium)
      ? Math.max(0, inputs.acaEmbeddedNetPremium)
      : null;
  // HEALTH PREMIUM TERM (build v208): the entered annual
  // amounts, clamped at $0 like every annual amount the march
  // reads. The term is ACTIVE when any one is entered; while
  // active the v135 embedded reconciliation never engages
  // (the per-year premiumReconcile below is gated on
  // !healthActive) — spending is read as excluding health
  // premiums and the year's actual premium is funded on top.
  const healthAcaHouseholdDollars =
    inputs.healthPremiumAcaHousehold != null &&
    Number.isFinite(inputs.healthPremiumAcaHousehold)
      ? Math.max(0, inputs.healthPremiumAcaHousehold)
      : null;
  const healthAcaSingleDollars =
    inputs.healthPremiumAcaSingle != null &&
    Number.isFinite(inputs.healthPremiumAcaSingle)
      ? Math.max(0, inputs.healthPremiumAcaSingle)
      : null;
  const healthMedicarePerPersonDollars =
    inputs.healthPremiumMedicarePerPerson != null &&
    Number.isFinite(inputs.healthPremiumMedicarePerPerson)
      ? Math.max(0, inputs.healthPremiumMedicarePerPerson)
      : null;
  const healthActive =
    healthAcaHouseholdDollars != null ||
    healthAcaSingleDollars != null ||
    healthMedicarePerPersonDollars != null;
  const growth = Math.max(0, 1 + inputs.expectedReturnPct / 100);
  const gainPct = Math.min(100, Math.max(0, 100 - inputs.taxableBasisPct)) / 100;
  // BASIS-DRIFT (entered basis % only): the taxable account
  // carries a basis-DOLLARS ledger alongside its balance, and
  // ordinary draws price their gains off the ledger's CURRENT
  // ratio (basis $ ÷ balance) instead of the flat starting %.
  // The ledger starts at taxableBasisPct% of the starting
  // taxable balance; it NEVER grows with returns (balance
  // growth adds nothing); every outflow from Taxable reduces
  // it pro-rata at the ratio then in force; every inflow of
  // after-tax money (the surplus sweep, a settlement credit)
  // raises it dollar-for-dollar; harvesting adds the harvested
  // gain. Invariant: basis $ ≥ 0 at every step (it may pass
  // the balance when the pool is underwater or reinvested
  // yield outruns the return — basis is dollars paid), and
  // the basis share rises only via inflows, reinvested yield,
  // or harvests — so
  // year-1 draws price exactly as the flat-% model did (the
  // starting ratio IS the entered %), and divergence emerges
  // only as growth and draws move the ratio. Gains harvesting
  // composes on this same ledger: its available unrealized
  // gain is balance − basis dollars at settlement end.
  // BLANK basis (taxableBasisBlank): drift is OFF and every
  // figure takes the pre-drift code path bit-identically —
  // draws price at the flat gainPct above (0 in practice: the
  // record layer maps blank to 100) and the ledger keeps its
  // legacy harvest-only update below.
  const driftOn = inputs.taxableBasisBlank !== true;
  const harvestOn =
    strategy.gainsHarvest === true && inputs.taxableBasisBlank !== true;
  // The spouse's marketplace / Medicare boundary age: her ACA
  // pricing runs while her age is under this age, and her
  // Medicare / IRMAA premium count starts at it. Absent / null
  // input = 65 — the pre-field boundary, bit-identical.
  const spouseAcaEndAge = inputs.acaSpouseEndAge ?? 65;
  const basisPctClamped = Math.min(100, Math.max(0, inputs.taxableBasisPct)) / 100;
  // EXACT-DOLLARS BASIS (fix round — SHOULD-C2): when the
  // caller carries the starting basis in dollars (the dynamic
  // re-anchor does), it wins over the percentage — the pct
  // round-trips through a clamp to 100 and loses underwater
  // basis. Gated on drift: a blank basis keeps its legacy
  // path bit-identically (the dollars are inert there).
  let taxableBasisDollars =
    driftOn && inputs.taxableBasisStartDollars != null
      ? Math.max(0, inputs.taxableBasisStartDollars)
      : basisPctClamped * inputs.taxableStart;
  // BASIS TIERS: when the plan carries tiers (and an entered
  // basis — the record layer never pairs tiers with a blank
  // basis), the single basis ledger above becomes a per-tier
  // ledger and the scalar follows as its total. Starting basis
  // dollars per tier = pool × share% × basis%; every tier then
  // drifts through the same machinery the pool used (balances
  // grow, basis dollars do not). Shares are normalized to sum
  // to the whole pool (writer data already sums to 100, so the
  // normalization is float dust there). A single tier at the
  // plan's basis % reproduces the single pool to the cent: its
  // one ratio IS the pool ratio at every step.
  // EXACT LEDGER (Engine Review core 2026-11-21, Build 1):
  // when the march carries a dollar tier ledger it wins over
  // the percentage form (the pct round-trip is lossy for
  // underwater tiers — see the taxableTierLedger note).
  const ledgerActive =
    driftOn &&
    Array.isArray(inputs.taxableTierLedger) &&
    inputs.taxableTierLedger.length > 0;
  const tiersActive =
    ledgerActive ||
    (driftOn &&
      Array.isArray(inputs.taxableTiers) &&
      inputs.taxableTiers.length > 0);
  let tierState: TierLedger[] | null = null;
  if (ledgerActive && Array.isArray(inputs.taxableTierLedger)) {
    // Rebuild tierState from the snapshot: cloned dollars,
    // inflow false (a later buy creates a fresh inflow tier —
    // pricing-neutral: both are 100%-basis, sales rank by
    // ratio), cash from the snapshot flag, with the ratio
    // rule as the fallback for a flag-less ledger. The
    // fallback's precondition (NICE-A2, fix round): it can
    // only identify the cash tier when no UNDERWATER non-cash
    // tier (basis > balance) precedes it — such a tier also
    // satisfies basis >= bal. Snapshots always carry flags,
    // so only hand-built flag-less ledgers can hit it.
    const snapshot = inputs.taxableTierLedger;
    const flaggedIndex = snapshot.findIndex((t) => t.cash === true);
    let fallbackClaimed = false;
    tierState = snapshot.map((t, i) => {
      const cash =
        flaggedIndex >= 0
          ? i === flaggedIndex
          : !fallbackClaimed && t.bal > 0 && t.basis >= t.bal;
      if (cash) fallbackClaimed = true;
      return { bal: t.bal, basis: t.basis, inflow: false, cash };
    });
    taxableBasisDollars = tierState.reduce((s, t) => s + t.basis, 0);
  } else if (tiersActive && Array.isArray(inputs.taxableTiers)) {
    const rawTiers = inputs.taxableTiers;
    const shareTotal = rawTiers.reduce(
      (s, t) => s + Math.max(0, t.sharePct),
      0,
    );
    let cashTierClaimed = false;
    tierState = rawTiers.map((t) => {
      const share =
        shareTotal > 0 ? Math.max(0, t.sharePct) / shareTotal : 0;
      const bal = inputs.taxableStart * share;
      const basisPctClampedTier = Math.min(100, Math.max(0, t.basisPct));
      const basis = bal * (basisPctClampedTier / 100);
      // The cash tier (spend-from-cash): the FIRST tier at a
      // 100% basis — the lot that splits the pool's cash out.
      const cash = !cashTierClaimed && basisPctClampedTier >= 100;
      if (cash) cashTierClaimed = true;
      return { bal, basis, inflow: false, cash };
    });
    taxableBasisDollars = tierState.reduce((s, t) => s + t.basis, 0);
  }

  // SPEND-FROM-CASH sleeve state (see the RothPlanInputs note
  // and THE SLEEVE INVARIANT there): the dollars of the pool
  // that are cash, tracked as an accounting sub-ledger of the
  // pool like the basis tiers. Off (pct blank / 0) the sleeve
  // is $0 and every figure takes the pre-build path exactly.
  // With tiers the sleeve IS the cash tier's balance; in the
  // single pool it starts at the threaded sleeve size, capped
  // at the pool it describes. The starting value comes from
  // deriveSpendFromCashSleeveStartDollars — the single
  // derivation the compute effectiveInputs echoes also use
  // (R4-3, F7), so the echoed sleeve is the priced sleeve by
  // construction.
  const spendCashPctRaw = inputs.spendFromCashPct ?? null;
  const spendCashPct =
    spendCashPctRaw == null
      ? 0
      : Math.min(100, Math.max(0, spendCashPctRaw));
  const cashTierIndex =
    tierState != null ? tierState.findIndex((t) => t.cash === true) : -1;
  let sleeveDollars = deriveSpendFromCashSleeveStartDollars(inputs);

  let lifetimeFederalTax = 0;
  let lifetimeStateTax = 0;
  let lifetimePenalty = 0;
  let lifetimeIrmaa = 0;
  let lifetimeAcaKept = 0;
  // LOOKBACK + ELIGIBILITY SUMMARIES (Engine Review 6): the
  // premium years whose IRMAA is unknown (no lookback entry)
  // and the ACA-priced years under 100% FPL, in year order.
  const irmaaLookbackMissingYears: number[] = [];
  const acaBelow100FplYears: number[] = [];
  // CLIFF-CAP INOPERATIVE YEARS (Engine Review C9, Build 5
  // NICEs — W5 §3/§6): the ACA years where the cliff cap
  // cannot defend the cliff because mandatory income alone
  // breaches it, in year order.
  const cliffCapInoperativeYears: number[] = [];
  // EARLY-WITHDRAWAL UNKNOWN YEARS (Engine Review C9, Build 1):
  // the years whose pre-59½ pre-tax spending draw was priced
  // while the drawing owner's eligibility was unanswered.
  const earlyWithdrawalUnknownYears: number[] = [];
  // ROTH BASIS UNKNOWN YEARS (Engine Review C9, Build 2 —
  // W3): the years whose Roth draw was priced while the
  // drawing owner's Roth composition was unentered.
  const rothBasisUnknownYears: number[] = [];
  let lifetimeEducationRefundable = 0;
  // EDUCATION REFUND DEPOSIT (Build D): the refundable AOTC
  // portion a year prices is cash the household receives when
  // that year's return is filed — the FOLLOWING spring. The
  // march carries it here, undeposited, and lands it in the
  // taxable pool at the start of the next simulated year (see
  // the deposit at the top of the year loop), at 100% basis,
  // so from that year on it funds spending and taxes and grows
  // like any other taxable dollar. Before this build the
  // credit was scored (it reduces net cost in
  // lifetimeEducationRefundable) but never deposited, so the
  // score counted a dollar no balance ever received. $0 in
  // every year of a plan with no refundable credit, so such
  // plans price bit-identically to before.
  let pendingEduRefund = Math.max(0, inputs.pendingEduRefundStart ?? 0);
  let lifetimeAmt = 0;
  let lifetimeSsCollected = 0;
  let lifetimeUnpaidTax = 0;
  let lifetimeHealthPremiumGross = 0;
  let lifetimeHealthPremiumNet = 0;
  // Capital-loss carryforward ledger state (T4): the banked
  // loss entering the plan, by character. Each year nets it
  // against the year's own gains in the statutory order (see
  // applyLossLedger); what survives becomes the next year's
  // state. It starts at the entering inputs (absent / 0 =
  // none) and can only shrink from there — the march itself
  // never realizes a net capital loss (see the RothYearDetail
  // note) — so a plan that enters with no banked loss holds a
  // $0 ledger in every year and prices bit-identically to
  // before this build.
  let lossCarrySt = Math.max(0, inputs.capitalLossCarryInSt ?? 0);
  let lossCarryLt = Math.max(0, inputs.capitalLossCarryInLt ?? 0);
  // Washington-attributable sub-state (build v101): the
  // part of each character's banked loss attributable to
  // Washington-allocated sales, entering from the plan's
  // capitalLossCarryInStWa / capitalLossCarryInLtWa (each
  // clamped to its character's total — a portion, never
  // more than the pool) and replaced each year by that
  // year's reconciled Washington carry-out, exactly as the
  // character totals above are replaced by the carry-out.
  // All $0 in a plan that enters no Washington attribution,
  // which is what keeps such a plan's Washington base at the
  // gross gains, bit-identical to before this build.
  let lossCarryWaSt = Math.min(
    lossCarrySt,
    Math.max(0, inputs.capitalLossCarryInStWa ?? 0),
  );
  let lossCarryWaLt = Math.min(
    lossCarryLt,
    Math.max(0, inputs.capitalLossCarryInLtWa ?? 0),
  );
  // Gift what-if outflow state (see the input fields): applied
  // exactly once, in the first simulated year at or past the
  // gift age. Never set on a main run, so no main figure moves.
  let giftOutflowApplied = false;
  // Bunching alternation counter: counts ACA-active years inside
  // the conversion window, in order — even counts are conversion
  // years, odd counts are $0 years. Only advances for a bunching
  // strategy; with bunching off it is never read.
  let acaBunchCounter = 0;
  // Flexible spending: the applied return pct of the prior
  // simulated year (the series value when a series supplied
  // one, else the plan's expectedReturnPct) — the trigger the
  // next year's spending need reads. Null before the first
  // simulated year, which is therefore never cut. Updated at
  // the growth step of every simulated year, retired or not,
  // so the first retirement year's trigger reads the last
  // pre-retirement year's return.
  let priorYearReturnPct: number | null =
    inputs.priorYearReturnPctStart ?? null;

  // First-RMD deferral state (Engine Review 5, E5-S2): carried
  // across the march's years by settleFirstRmdDeferral. Seeded
  // from the cross-engine inputs: a person whose first RMD an
  // earlier engine already priced (or deferred, via a positive
  // carry-in) has had their first RMD year, so the march's
  // first computed RMD for them is the SECOND one and the
  // election cannot defer it a second time. The attainment
  // year itself counts too: a march whose first simulated year
  // is already PAST a person's first RMD year (ceil of the RMD
  // age below the starting age) seeds had true for them — the
  // first RMD year passed unpriced, so the first computed RMD
  // here is not the first. Pending starts at $0: a carried-in
  // amount is owed through the first year's carryIn, not
  // through pending, so it is never paid twice.
  const deferralState: FirstRmdDeferralState = {
    hadPrimary:
      inputs.firstRmdAlreadyPricedPrimary === true ||
      (inputs.firstRmdDeferredCarryPrimary ?? 0) > 0 ||
      inputs.startYear - inputs.birthYearPrimary >
        Math.ceil(rmdAgeForBirthYear(inputs.birthYearPrimary)),
    hadSpouse:
      inputs.firstRmdAlreadyPricedSpouse === true ||
      (inputs.firstRmdDeferredCarrySpouse ?? 0) > 0 ||
      (inputs.birthYearSpouse != null &&
        inputs.startYear - inputs.birthYearSpouse >
          Math.ceil(rmdAgeForBirthYear(inputs.birthYearSpouse))),
    pendingPrimary: 0,
    pendingSpouse: 0,
  };

  for (
    let year = inputs.startYear;
    year - inputs.birthYearPrimary <= inputs.endAgePrimary;
    year++
  ) {
    const age = year - inputs.birthYearPrimary;
    const spouseAge =
      inputs.birthYearSpouse != null ? year - inputs.birthYearSpouse : null;
    // This year's effective spending draw order (the draw-order
    // switch: the after-order from the switch age onward; the
    // base order at every age when the switch is blank).
    const yearDrawOrder = effectiveDrawOrder(inputs, age);

    // Survivor state for the year. The death year itself still
    // files jointly, receives both benefits, and takes EACH
    // spouse's own RMD on their own balance, clock, and table —
    // exactly as if both had lived the year, so a spouse who
    // dies past their RMD age still takes their final RMD.
    // From the NEXT year the survivor prices alone as a single
    // filer, and only the balances REMAINING after the death
    // year combine on the survivor's side.
    const isDeathYear = survOn && year === survDeathYear;
    const isSurvivorYear = survOn && survDeathYear != null && year > survDeathYear;
    if (survOn && survDeathYear != null && year > survDeathYear && !survCombined) {
      // The balances each side brings to the combine — read
      // BEFORE the balances combine below, so the eligibility
      // rule can tell a $0 side (no dollars, so no unknown
      // dollars) from a nonzero one.
      const pretaxPBeforeCombine = pretaxP;
      const pretaxSBeforeCombine = pretaxS;
      if (survWho === "primary") {
        pretaxS += pretaxP;
        pretaxP = 0;
      } else {
        pretaxP += pretaxS;
        pretaxS = 0;
      }
      // RULE-OF-55 (C9 Build 1; fix 4 — SHOULD 3): the eligible
      // dollars combine with the balances — but an unanswered
      // side nulls the combined pool ONLY when it holds nonzero
      // dollars. A $0 side contributed no dollars, so its null
      // contributes no unknown dollars and the combined pool
      // keeps the other side's ledger (the $0 side's null counts
      // as $0 eligible, never as unknown). Only when the
      // unanswered side's balance is > $0 can its unknown
      // dollars not be told apart from the known-eligible ones,
      // so only then does the survivor's pre-59½ draws price $0
      // penalty with the unknown flag set rather than sheltering
      // on a partial answer.
      const combinedEligibilityUnknown =
        (eligP == null && pretaxPBeforeCombine > 0) ||
        (eligS == null && pretaxSBeforeCombine > 0);
      if (survWho === "primary") {
        eligS = combinedEligibilityUnknown
          ? null
          : (eligS ?? 0) + (eligP ?? 0);
        eligP = null;
      } else {
        eligP = combinedEligibilityUnknown
          ? null
          : (eligP ?? 0) + (eligS ?? 0);
        eligS = null;
      }
      // ROTH LEDGERS (C9 Build 2 — W3): the two owners'
      // ledgers merge onto the survivor's side (treats-as-own)
      // — contributions add, lots concatenate FIFO, and the
      // merged 5-year clock is the EARLIER of the two first
      // years (Reg. §1.408A-6 Q&A-7(b)); a side whose
      // composition was unknown keeps the merged ledger
      // unknown (its dollars cannot be told apart from the
      // known side's). The combined balance sits on the
      // survivor's side; the deceased's side is $0. Once the
      // account is the survivor's own, the death event no
      // longer qualifies a distribution — the survivor's own
      // age governs every later draw, and no death waiver is
      // priced.
      if (survWho === "primary") {
        rothLedS = mergeRothOwnerLedgers(rothLedS, rothLedP);
        rothLedP = {
          ira: { balance: 0, contributions: 0, lots: [], firstYear: null, known: true },
          employer: { balance: 0, contributions: 0, lots: [], firstYear: null, known: true },
        };
      } else {
        rothLedP = mergeRothOwnerLedgers(rothLedP, rothLedS);
        rothLedS = {
          ira: { balance: 0, contributions: 0, lots: [], firstYear: null, known: true },
          employer: { balance: 0, contributions: 0, lots: [], firstYear: null, known: true },
        };
      }
      survCombined = true;
    }
    const effFilingStatus: FilingStatus = isSurvivorYear
      ? "single"
      : inputs.filingStatus;
    // The survivor's own age / birth year (the spouse when the
    // primary dies, the primary when the spouse dies).
    const survivorAge = survWho === "primary" ? spouseAge : age;
    const survivorBirthYear =
      survWho === "primary" ? inputs.birthYearSpouse : inputs.birthYearPrimary;
    // Ages the year's tax pricing runs on: after the death year
    // the filer IS the survivor, alone — their age drives the
    // 65+ counts and deductions, with no spouse on the return.
    const priceAgePrimary = isSurvivorYear ? (survivorAge ?? age) : age;
    const priceAgeSpouse = isSurvivorYear ? null : spouseAge;

    // T4 loss ledger: this year's carry-in snapshot and the
    // pricing transform every pricing of the year routes
    // through. Given the year's GROSS own gains (draws' gains
    // + any injected sale gain + harvested gains, at whatever
    // trial total a pricing is testing), ledgerFields returns
    // the priceYear fields for the NETTED year: the priced
    // ltcg is the net capital result after the carry-in
    // netting, the §1211(b) allowance rides alongside it, and
    // the Washington excise base is the gross gains minus
    // only the Washington-attributable carryforward the
    // gains absorbed (build v101 — the ONE shared place
    // the invariant in applyLossLedger's header is priced:
    // base = gross − Washington-attributable absorbed; with
    // no Washington attribution entered the absorbed part is
    // $0 and the base is the gross gains, exactly the pre-v101
    // figure). The fill base, every
    // settlement round, the ceiling re-solves, the harvest
    // search, and the marginal reprices all price through
    // this one transform, so they can never disagree about
    // the year's netting. In a year with no carry-in the
    // transform is the identity on the gain itself, with ONE
    // addition (FOLLOW-UP #3, engines review follow-up,
    // settled STAND): the year's own §1211(b) allowance on a
    // net capital LOSS — the in-year figure the single-year
    // pricer's gainsFieldsFor has always returned
    // (min(cap, −grossGains) on a loss, $0 otherwise). Before
    // this fix the march returned no allowance without an
    // entering carryforward, so a loss-only taxable
    // withdrawal (an underwater pool's sale, whose gain rate
    // is negative) priced its negative ltcg with the
    // allowance defaulted to $0 and overstated AGI, ACA
    // MAGI, and tax by the unclaimed $3,000. The allowance
    // is claimed here only — the year's carry-OUT ledger
    // (ledFinal below) runs when a carry-in entered OR the
    // year's own total gains are a net loss (SHOULD-1,
    // internal review round 1): a no-carry-in year's unused
    // loss beyond the allowance is banked, reconciled once
    // against the year's final taxable income.
    const carryInSt = lossCarrySt;
    const carryInLt = lossCarryLt;
    const carryInWaSt = lossCarryWaSt;
    const carryInWaLt = lossCarryWaLt;
    const ledgerOn = carryInSt > 0 || carryInLt > 0;
    const ledgerFields = (
      grossGains: number,
    ): { ltcg: number; capitalLossAllowance?: number; waGainsBase?: number } => {
      if (!ledgerOn) {
        return {
          ltcg: grossGains,
          capitalLossAllowance: Math.min(
            capitalLossAllowanceCap(effFilingStatus),
            Math.max(0, -grossGains),
          ),
        };
      }
      // A trial pricing reads only the netted result and
      // the CLAIMED allowance from the transform — never
      // its carry-out — so utilization is passed as
      // unbounded here; the year's carry-out is reconciled
      // once, at year end (ledFinal below), against the
      // final priced year's taxable income. The Washington
      // absorbed figure the base subtracts is
      // utilization-independent, so a trial pricing and the
      // year-end reconciliation agree on the base exactly.
      const led = applyLossLedger(
        { st: carryInSt, lt: carryInLt },
        grossGains,
        effFilingStatus,
        Number.POSITIVE_INFINITY,
        { st: carryInWaSt, lt: carryInWaLt },
      );
      return {
        ltcg: led.netResult,
        capitalLossAllowance: led.allowance,
        waGainsBase: r2(grossGains - led.waAbsorbedByGains),
      };
    };

    // 1. RMDs from the prior Dec 31 pre-tax balances — per
    // spouse, each on their own clock, each owner's table
    // selected by THAT owner's own beneficiary fact
    // (round-3 fix): the primary's RMD takes the Joint Life
    // table while both spouses are alive when the spouse is
    // the primary's sole beneficiary (spouseSoleBeneficiary)
    // and more than 10 years younger; the spouse's RMD takes
    // the Joint Life table only when the PRIMARY is the
    // spouse's sole beneficiary
    // (primarySoleBeneficiaryOfSpouse) and more than 10 years
    // younger — the two facts are separate, and neither is
    // read for the other owner. Fact absent / false → the
    // Uniform table, bit-identical to the pre-fix march. In
    // a combined (survivor) year the whole RMD runs on the
    // survivor's clock and the Uniform table (deliberately
    // unchanged: a survivor year's RMD is on an inherited
    // combined balance, which neither beneficiary fact
    // describes). The death year is NOT combined — it takes
    // the per-spouse branch below, so the deceased's final
    // RMD is figured exactly as if they had lived the year,
    // on their own beneficiary fact like any living year.
    const priorP = pretaxP;
    const priorS = pretaxS;
    const priorPretaxBalance = priorP + priorS;
    let rmdP = 0;
    let rmdS = 0;
    let divisorP: number | null = null;
    let divisorS: number | null = null;
    let tableP: "joint" | "uniform" | null = null;
    let tableS: "joint" | "uniform" | null = null;
    // First-RMD deferral (Engine Review 5, E5-S2): the amounts
    // deferred / paid-from-deferral this year, per person, for
    // the year detail. The settle step below prices them; with
    // no election all four stay $0 and the RMDs are exactly the
    // computed ones, as before.
    let rmdDeferredP = 0;
    let rmdDeferredS = 0;
    let rmdDeferredPaidP = 0;
    let rmdDeferredPaidS = 0;
    // A carry-in owed into the march's FIRST simulated year
    // (E5-S2, cross-engine): an amount the work-years roll
    // already deferred. $0 in every other year.
    const carryP =
      year === inputs.startYear ? (inputs.firstRmdDeferredCarryPrimary ?? 0) : 0;
    const carryS =
      year === inputs.startYear ? (inputs.firstRmdDeferredCarrySpouse ?? 0) : 0;
    if (survCombined) {
      const combinedPrior = survWho === "primary" ? priorS : priorP;
      const u =
        survivorAge != null && survivorBirthYear != null
          ? uniformRmdFor({
              priorDec31PreTax: combinedPrior,
              age: survivorAge,
              birthYear: survivorBirthYear,
            })
          : { rmd: 0, divisor: null };
      // In a combined year the RMD is the SURVIVOR's, on the
      // survivor's clock — so the survivor's own deferral
      // election settles it (the deceased's election cannot
      // defer a distribution the survivor takes).
      if (survWho === "primary") {
        const settled = settleFirstRmdDeferral(deferralState, {
          who: "spouse",
          computed: u.rmd,
          deferElected: inputs.firstRmdDeferralSpouse === true,
          deathYearForPerson: false,
          carryIn: carryS,
          // The survivor's attainment flag (their own clock):
          // a $0-balance first RMD year still counts, so a
          // later combined-balance year cannot defer.
          rmdAgeReached:
            survivorAge != null &&
            survivorBirthYear != null &&
            survivorAge >=
              Math.ceil(rmdAgeForBirthYear(survivorBirthYear)),
        });
        rmdS = settled.pay;
        rmdDeferredS = settled.deferredThisYear;
        rmdDeferredPaidS = settled.deferredPaid;
        divisorS = u.divisor;
        tableS = u.divisor != null ? "uniform" : null;
      } else {
        const settled = settleFirstRmdDeferral(deferralState, {
          who: "primary",
          computed: u.rmd,
          deferElected: inputs.firstRmdDeferralPrimary === true,
          deathYearForPerson: false,
          carryIn: carryP,
          rmdAgeReached:
            survivorAge != null &&
            survivorBirthYear != null &&
            survivorAge >=
              Math.ceil(rmdAgeForBirthYear(survivorBirthYear)),
        });
        rmdP = settled.pay;
        rmdDeferredP = settled.deferredThisYear;
        rmdDeferredPaidP = settled.deferredPaid;
        divisorP = u.divisor;
        tableP = u.divisor != null ? "uniform" : null;
      }
      // The DECEASED's carry-in (follow-up NICE 4N-2): the
      // branch above settles only the survivor's side, so a
      // carry belonging to the deceased entering at startYear
      // — degenerate input, death before plan start; the roll
      // never produces it — was dropped, never paid. Settle it
      // through the same helper: computed $0 (the combined RMD
      // above is the survivor's, on the combined balance) and
      // the election off (a deceased's election cannot defer a
      // distribution the survivor takes), so the carry is paid,
      // never re-deferred. The payment joins the SURVIVOR's
      // side RMD — the combined balance sits there, so the
      // deceased's side variable would clamp it away — while
      // the deferred-paid detail stays the deceased's own.
      const deceasedCarry = survWho === "primary" ? carryP : carryS;
      if (deceasedCarry > 0) {
        const settledD = settleFirstRmdDeferral(deferralState, {
          who: survWho === "primary" ? "primary" : "spouse",
          computed: 0,
          deferElected: false,
          deathYearForPerson: false,
          carryIn: deceasedCarry,
          rmdAgeReached: false,
        });
        if (survWho === "primary") {
          rmdS = r2(rmdS + settledD.pay);
          rmdDeferredPaidP = settledD.deferredPaid;
        } else {
          rmdP = r2(rmdP + settledD.pay);
          rmdDeferredPaidS = settledD.deferredPaid;
        }
      }
    } else {
      const rp = rmdForYear({
        priorDec31PreTax: priorP,
        agePrimary: age,
        ageSpouse: spouseAge,
        birthYearPrimary: inputs.birthYearPrimary,
        spouseSoleBeneficiary: inputs.spouseSoleBeneficiary,
      });
      const settledP = settleFirstRmdDeferral(deferralState, {
        who: "primary",
        computed: rp.rmd,
        deferElected: inputs.firstRmdDeferralPrimary === true,
        // A death in the first RMD year voids the deferral:
        // the amount is owed, so it is taken in the death year.
        deathYearForPerson: isDeathYear && survWho === "primary",
        carryIn: carryP,
        // Attainment flag: a $0-balance first RMD year still
        // counts as the first (see settleFirstRmdDeferral).
        rmdAgeReached:
          age >= Math.ceil(rmdAgeForBirthYear(inputs.birthYearPrimary)),
      });
      rmdP = settledP.pay;
      rmdDeferredP = settledP.deferredThisYear;
      rmdDeferredPaidP = settledP.deferredPaid;
      divisorP = rp.divisor;
      tableP = rp.table;
      if (spouseAge != null && inputs.birthYearSpouse != null) {
        // The spouse's own RMD, priced by the SAME rule as
        // the primary's with the roles swapped — and gated
        // on HER beneficiary fact (the primary is HER sole
        // beneficiary), never on the primary's own fact.
        // Absent / false → rmdForYear's Uniform branch,
        // term-for-term the uniformRmdFor figure this
        // replaces, so an existing record prices
        // bit-identically.
        const rs = rmdForYear({
          priorDec31PreTax: priorS,
          agePrimary: spouseAge,
          ageSpouse: age,
          birthYearPrimary: inputs.birthYearSpouse,
          spouseSoleBeneficiary:
            inputs.primarySoleBeneficiaryOfSpouse === true,
        });
        const settledS = settleFirstRmdDeferral(deferralState, {
          who: "spouse",
          computed: rs.rmd,
          deferElected: inputs.firstRmdDeferralSpouse === true,
          deathYearForPerson: isDeathYear && survWho === "spouse",
          carryIn: carryS,
          rmdAgeReached:
            spouseAge != null &&
            inputs.birthYearSpouse != null &&
            spouseAge >=
              Math.ceil(rmdAgeForBirthYear(inputs.birthYearSpouse)),
        });
        rmdS = settledS.pay;
        rmdDeferredS = settledS.deferredThisYear;
        rmdDeferredPaidS = settledS.deferredPaid;
        divisorS = rs.divisor;
        tableS = rs.table;
      }
    }
    const rmd = r2(rmdP + rmdS);
    const rmdDivisor = divisorP ?? divisorS;
    const rmdTable = tableP ?? tableS;
    const pretaxPAfterRmd = Math.max(0, pretaxP - rmdP);
    const pretaxSAfterRmd = Math.max(0, pretaxS - rmdS);
    const pretaxAfterRmd = pretaxPAfterRmd + pretaxSAfterRmd;
    // RULE-OF-55 (C9 Build 1): the RMD is a pre-tax outflow
    // like any other, so it consumes the eligible dollars
    // first within that owner's pool. RMDs price at 73+ (past
    // 59½), so no penalty ever attaches here — this only keeps
    // the ledger true for later years.
    const eligPAfterRmd =
      eligP == null ? null : Math.max(0, eligP - rmdP);
    const eligSAfterRmd =
      eligS == null ? null : Math.max(0, eligS - rmdS);

    // Social Security received this year (per-spouse claim ages).
    // Through the death year both benefits price as entered;
    // from the next year the survivor keeps only the LARGER of
    // the two benefits, at its already-modeled claim-age amount
    // (each side counted once its own claim age is reached, the
    // deceased's side by the age they would have been).
    const ssPrimaryThisYear =
      inputs.ssPrimaryStartAge != null && age >= inputs.ssPrimaryStartAge
        ? effectiveSsPrimaryAnnual(inputs)
        : 0;
    const ssSpouseThisYear =
      inputs.ssSpouseStartAge != null &&
      spouseAge != null &&
      spouseAge >= inputs.ssSpouseStartAge
        ? effectiveSsSpouseAnnual(inputs)
        : 0;
    // Survivor Social Security mode (Engine Review 5, E5-S1):
    // SIMPLIFIED (default — survivorClaimAge absent) keeps the
    // larger of the two entered benefits, with the limitations
    // the note above survivorBenefitAnnualEnhanced quantifies
    // (no survivor claiming-age reduction, no benefit before
    // the deceased's would-be claim age, no 82.5%-of-PIA
    // floor, no delayed credits to death). ENHANCED (opt-in —
    // survivorClaimAge set) prices the SSA survivor rules
    // through that helper instead: the survivor FRA table, the
    // claiming-age reduction from 60, the widow(er)'s limit as
    // a cap on the reduced benefit, delayed credits accrued to
    // the month of death, eligibility from 60 — the survivor
    // still keeping only the larger of their own benefit and
    // the survivor benefit, never the sum. The death year
    // itself prices both benefits as entered (the survivor
    // year starts the year AFTER the death year), so neither
    // mode touches it; a survivor year whose birth years are
    // missing falls back to the simplified max rather than
    // pricing the helper on an invented birth year.
    // Clamped to the 60–70 claiming window here, matching the
    // helper's own clamp — so the year detail echoes the age
    // actually priced, not a raw out-of-range input.
    const survivorClaimAgeInput =
      inputs.survivorClaimAge != null
        ? Math.min(70, Math.max(60, Math.round(inputs.survivorClaimAge)))
        : null;
    const deceasedBirthYear =
      survWho === "primary"
        ? inputs.birthYearPrimary
        : inputs.birthYearSpouse;
    const survivorEnhanced =
      isSurvivorYear &&
      survivorClaimAgeInput != null &&
      survivorBirthYear != null &&
      survivorAge != null &&
      deceasedBirthYear != null;
    let ssBenefits: number;
    if (survivorEnhanced) {
      const deceasedIsPrimary = survWho === "primary";
      ssBenefits = survivorBenefitAnnualEnhanced({
        deceasedAnchorAnnual: deceasedIsPrimary
          ? effectiveSsPrimaryAnnual(inputs)
          : effectiveSsSpouseAnnual(inputs),
        deceasedAnchorAge: deceasedIsPrimary
          ? inputs.ssPrimaryStartAge
          : inputs.ssSpouseStartAge,
        deceasedBirthYear: deceasedBirthYear,
        deceasedDeathAge:
          (survDeathYear ?? year) - deceasedBirthYear,
        survivorBirthYear: survivorBirthYear,
        survivorAge: survivorAge,
        survivorClaimAge: survivorClaimAgeInput,
        ownAnnualThisYear: deceasedIsPrimary
          ? ssSpouseThisYear
          : ssPrimaryThisYear,
      });
    } else {
      ssBenefits = isSurvivorYear
        ? Math.max(ssPrimaryThisYear, ssSpouseThisYear)
        : ssPrimaryThisYear + ssSpouseThisYear;
    }

    // ACA state for the year: ACA pricing is active only from
    // the retirement-age year onward, while anyone in the
    // household is on the marketplace (his years to 65, hers to
    // the spouse ACA end age — 65 unless the plan sets one —
    // filing jointly: household MAGI sets the credit throughout).
    // Pre-retirement years are not marketplace years, so no
    // credit, cliff cap, under-138 flag, or not-priced counting
    // applies to them — one consistent scope everywhere. After
    // a death, only the survivor counts, alone, at household
    // size 1.
    const retirementYear = inputs.birthYearPrimary + inputs.retirementAge;
    const inAcaScope = year >= retirementYear;
    const primaryOnAca = inAcaScope && age < 65 && !(isSurvivorYear && survWho === "primary");
    const spouseOnAca =
      inAcaScope && spouseAge != null && spouseAge < spouseAcaEndAge && !(isSurvivorYear && survWho === "spouse");
    const acaActive = primaryOnAca || spouseOnAca;
    const householdSize = isSurvivorYear
      ? 1
      : acaHouseholdSizeForYear(
          inputs.acaHouseholdSize,
          inputs.acaHouseholdSchedule,
          year,
        );
    // Benchmark selection keys on WHO is on the marketplace
    // that year, not on household size alone: the FAMILY
    // benchmark applies only when BOTH spouses are on ACA in
    // a household of 3 or more and a family figure is entered;
    // a both-on-ACA year otherwise prices off the couple
    // figure. A year with only ONE spouse on ACA prices off
    // the one-spouse figure regardless of household size (a
    // spouse-only year at household size 5 is not a family
    // marketplace year). Household size still drives the FPL
    // cliff and the applicable percentage. With the family
    // field blank, every year falls back to the figure that
    // priced it before the family field existed, so a blank
    // family field leaves every priced figure bit-identical.
    const benchmark =
      primaryOnAca && spouseOnAca
        ? householdSize >= 3 && inputs.acaBenchmarkFamily != null
          ? inputs.acaBenchmarkFamily
          : inputs.acaBenchmarkCouple
        : acaActive
          ? inputs.acaBenchmarkSingle
          : null;
    const acaCliffDollars = acaActive
      ? 4 * fplFor(householdSize, year - 1)
      : null;
    // ACA PREMIUM RECONCILIATION (build v135): this year
    // reconciles when the plan separates an embedded premium
    // AND the year prices a credit (ACA active with a
    // benchmark). The settlement's initial assumed credit is
    // the credit that would leave this year's net premium
    // exactly at the embedded amount (benchmark − embedded,
    // clamped to [0, benchmark]) — with that assumption the
    // first settlement round funds the base need verbatim, and
    // the year-level iteration (see settleYear) then moves the
    // funded need to the credit the settlement actually
    // prices.
    const premiumReconcile =
      !healthActive &&
      premiumEmbeddedDollars != null &&
      acaActive &&
      benchmark != null;
    // HEALTH PREMIUM TERM (build v208): this year's gross
    // marketplace premium under the entered term — the
    // household amount when both spouses are on the
    // marketplace, the single amount when exactly one is, a
    // null applicable amount falling back to the year's
    // benchmark (null benchmark = no premium can be stated,
    // $0). The single amount is ONE shared amount for both
    // one-spouse cases: a primary-only year and a spouse-only
    // year price the same entered single amount — there is no
    // separate entered premium per spouse, so different
    // premiums for the two cases cannot be priced (see the
    // field's contract text). The Medicare part is computed with
    // personsOnMedicare below. The term funds premiums only
    // in retired years (year >= retirementYear is already
    // the ACA scope; the charge itself is gated on the
    // year's spending need existing — see settleRound).
    const healthGrossAca = !healthActive
      ? 0
      : !acaActive
        ? 0
        : primaryOnAca && spouseOnAca
          ? (healthAcaHouseholdDollars ?? benchmark ?? 0)
          : (healthAcaSingleDollars ?? benchmark ?? 0);
    const healthAcaThisYear = healthActive && acaActive && healthGrossAca > 0;
    // ENROLLMENT-PREMIUM CAP SCOPE (R3, parity re-review):
    // the retained-credit cap below keys on this wider
    // condition — the term active for an ACA-covered person
    // — NOT on healthAcaThisYear. An explicitly entered $0
    // premium is an entered premium: it activates the term
    // (healthActive) and the applicable gross is $0, so the
    // year's retained credit is capped at $0. Gating the cap
    // on healthGrossAca > 0 let that year fall into the
    // uncapped branch and keep the whole benchmark credit
    // against a $0 premium — a phantom credit in the score.
    // The other healthAcaThisYear uses (the funded net
    // premium, the settlement's credit feedback) are
    // unaffected by a $0 gross either way — the net premium
    // at a $0 gross is $0 under both conditions — so they
    // keep the narrower gate. When the applicable amount is
    // null the gross falls back to the benchmark, against
    // which the credit can never exceed anyway, so this
    // wider gate moves nothing but the explicit-zero case.
    const healthAcaCapThisYear = healthActive && acaActive;
    const premiumInitialCredit = premiumReconcile
      ? Math.min(
          Math.max(0, benchmark - premiumEmbeddedDollars),
          benchmark,
        )
      : 0;

    // 2. Conversion — the strategy's fill decision for the year.
    // In year 1 the amount already converted this calendar year
    // is part of the year's priced conversion income: the fill
    // solves for the ADDITIONAL conversion that tops the year up
    // to the ceiling (additional = max(0, target − already)).
    // Only the additional amount moves between buckets — the
    // already-converted amount is already reflected in the
    // starting balances.
    const forceZeroConversion =
      opts?.forceZeroConversionYear != null &&
      year === opts.forceZeroConversionYear;
    const already =
      year === inputs.startYear && !forceZeroConversion
        ? Math.max(0, inputs.convertedAlreadyThisYear)
        : 0;
    const inWindow = age >= inputs.windowStartAge && age <= inputs.windowStopAge;
    // This year's effective ceilings. Identical to the strategy's
    // ceilings except for a bunching strategy in an ACA-active
    // in-window year: even ACA years convert with the ACA cliff
    // cap stripped (the big year deliberately forfeits the
    // credit), odd ACA years convert $0 (bunchZero). The user's
    // already-converted amount is still priced in a $0 year — it
    // is their conversion, not the strategy's.
    let yearCeilings = strategy.ceilings;
    let bunchZero = false;
    if (strategy.ceilings && strategy.bunching && acaActive && inWindow) {
      if (acaBunchCounter % 2 === 1) {
        bunchZero = true;
      } else {
        yearCeilings = { ...strategy.ceilings, acaCliffCap: false };
      }
      acaBunchCounter++;
    }
    // ERA-AWARE ACA CLIFF CAP (acaCliffCapFamilyOnly): when the
    // strategy carries both the cliff cap and the family-only
    // flag, the cap defends the cliff only in years BEFORE the
    // plan's first household-schedule step year. From that year
    // on, the cliff cap is switched off for the year — no conversion
    // limiting and no pre-tax draw shrinking for the cliff — and
    // every consumer of yearCeilings below (the fill, the capped
    // draw, the ceiling-convergence re-solve, the cliff draw
    // convergence, the harvest limits, the year's cap records)
    // sees the cap as off, so the year prices undefended. The
    // gate keys on the FIRST step year only, however many steps
    // follow: once the household has stepped away from its
    // initial size the cap stays off through every later step.
    // The ACA CREDIT is untouched: it reads householdSize (the
    // year's governing schedule size) and the final priced
    // ACA MAGI, never this flag. With the flag off, or with no
    // schedule steps set, yearCeilings is exactly what it was
    // before this build and the year prices bit-identically.
    // Bunching composes naturally: it may already have stripped
    // the cap for its alternating year, and a bunching $0 year
    // stays $0 — post-first-step years are uncapped regardless
    // of the bunching counter. No survivor special-casing: the
    // gate keys on the first step year only.
    let eraCliffOff = false;
    const firstStepYear = acaFirstStepYear(inputs.acaHouseholdSchedule);
    if (
      yearCeilings?.acaCliffCap === true &&
      yearCeilings.acaCliffCapFamilyOnly === true &&
      firstStepYear != null &&
      year >= firstStepYear
    ) {
      eraCliffOff = true;
      yearCeilings = { ...yearCeilings, acaCliffCap: false };
    }
    // When the cliff was the year's ONLY ceiling, switching it
    // off leaves no fill target at all. fillConversion reads an
    // all-off ceilings object as "fill without limit", which is
    // NOT what an uncapped year means for a fill strategy — the
    // strategy simply converts nothing that year, draws sized
    // by spending alone — so the fill is skipped outright.
    const eraZeroFill =
      eraCliffOff && yearCeilings != null && !ceilingsActive(yearCeilings);
    // ACA CLIFF SAFETY BUFFER: the target every cliff consumer
    // below aims at — the true cliff less the plan's buffer,
    // floored at 0. Because it derives from yearCeilings (the
    // era-adjusted ceilings), the buffer applies in exactly
    // the years the cliff cap itself applies: before the
    // first schedule step in a family-only plan, never after it, and
    // never when the cap is off. With the buffer unset it
    // equals acaCliffDollars, so every consumer below prices
    // bit-identically to before. NOT a pricing input: the ACA
    // credit reads the true cliff (acaCliffDollars / the
    // priced year's own acaResult) on actual MAGI, never this.
    const acaTargetDollars =
      acaCliffDollars != null
        ? Math.max(
            0,
            acaCliffDollars -
              (yearCeilings?.acaCliffCap === true
                ? Math.max(0, yearCeilings.acaCliffBuffer ?? 0)
                : 0),
          )
        : null;
    const guardrailTargetPct =
      strategy.guardrail && yearCeilings?.bracketTopPct != null
        ? yearCeilings.bracketTopPct
        : null;
    // EDUCATION REFUND DEPOSIT (Build D): last year's
    // refundable AOTC portion lands in the taxable pool at
    // the START of this year — the prior year's return is
    // filed this spring — before this year's yields, fill,
    // and settlement run, so it funds this year's spending
    // and taxes and grows with the pool. It arrives at 100%
    // basis: on the drift path the basis dollars rise
    // one-for-one (the single-pool basisIn treatment every
    // after-tax inflow gets); with basis tiers it merges
    // into the ledger's inflow tier at 100% basis, like
    // every after-tax inflow (buyIntoTiers). The spend-from-
    // cash sleeve does not claim it — the sleeve is the
    // starting pool's cash sub-ledger, and inflows (surplus
    // sweeps included) never raise it. A $0 pending deposit
    // moves nothing.
    if (pendingEduRefund > 0) {
      taxable += pendingEduRefund;
      if (driftOn) {
        if (tiersActive && tierState) {
          buyIntoTiers(tierState, pendingEduRefund);
          taxableBasisDollars = tierState.reduce((s, t) => s + t.basis, 0);
        } else {
          taxableBasisDollars += pendingEduRefund;
        }
      }
      pendingEduRefund = 0;
    }
    // Gift what-if outflow (gift comparison runs only): the
    // gifted shares leave the Taxable bucket at the start of
    // the gift year — before any of this year's pricing — so
    // they stop growing for the parents from the gift year
    // onward and fund none of the year's taxes or spending.
    // A gift is not a sale: no gain is realized by the outflow.
    if (
      !giftOutflowApplied &&
      inputs.giftOutflowAge != null &&
      (inputs.giftOutflowAmount ?? 0) > 0 &&
      age >= inputs.giftOutflowAge
    ) {
      // Basis removal for the gifted shares (no gain is
      // realized by the outflow either way). When the gift
      // comparison supplies the parcel's own basis
      // (giftOutflowBasis — specific-lot semantics), exactly
      // that basis leaves with the shares: in the single pool
      // the ledger drops by the parcel's basis, clamped to
      // the ledger itself. With basis tiers the tier BALANCES
      // still fall pro-rata by balance, as before (the parcel
      // is not identified with any one tier), but tier basis
      // is reduced so the TOTAL basis removed equals the
      // parcel's basis exactly (clamped to the total basis):
      // forced removals first (a tier whose basis would
      // exceed its post-removal balance sheds the excess —
      // but only up to the parcel's basis in total: when the
      // forced need alone exceeds the parcel, the parcel is
      // allocated across the forced tiers in proportion to
      // their forced need and no more basis leaves than the
      // parcel carries, so an underwater tier can stay
      // underwater rather than the gift silently removing
      // basis the parcel never had — core engine review
      // 2026-11-21, S-5), then any remaining parcel basis
      // allocated pro-rata to the tiers' basis, clamped at
      // each tier's own basis, with any clamped remainder
      // redistributed to tiers with headroom until the full
      // parcel basis is removed; no tier's basis goes below
      // 0. The one exception: a gift that removes the ENTIRE
      // taxable pool takes all of its basis with it — no
      // basis can stand behind a $0 pool. When
      // giftOutflowBasis is ABSENT, the legacy
      // fallback applies: the gifted shares carry a pro-rata
      // share of the basis dollars out with them — the ratio
      // itself is unchanged by the removal — pro-rata across
      // every tier alike, so each tier's own ratio is
      // unchanged too.
      if (driftOn && taxable > 0) {
        const removed = taxable - Math.max(0, taxable - (inputs.giftOutflowAmount ?? 0));
        if (inputs.giftOutflowBasis != null) {
          const parcelBasis = Math.min(
            Math.max(inputs.giftOutflowBasis, 0),
            taxableBasisDollars,
          );
          if (tiersActive && tierState) {
            const frac = removed / taxable;
            for (const t of tierState) {
              t.bal -= t.bal * frac;
            }
            // S-5: the total removed is the parcel's basis
            // exactly — or, when the gift takes the whole
            // pool, the whole basis (see the note above).
            const basisToRemove =
              removed >= taxable ? taxableBasisDollars : parcelBasis;
            let removedBasis = 0;
            const forcedNeeds = tierState.map((t) =>
              Math.max(0, t.basis - t.bal),
            );
            const forcedTotal = forcedNeeds.reduce((sum, f) => sum + f, 0);
            if (forcedTotal > 0) {
              // Forced removals are prioritized but capped at
              // the parcel: proportional shares when the
              // forced need exceeds what the parcel carries.
              const forcedScale = Math.min(1, basisToRemove / forcedTotal);
              tierState.forEach((t, i) => {
                const forced = (forcedNeeds[i] ?? 0) * forcedScale;
                if (forced > 0) {
                  t.basis -= forced;
                  removedBasis += forced;
                }
              });
            }
            let remaining = basisToRemove - removedBasis;
            while (remaining > 1e-9) {
              const totalBasis = tierState.reduce((s, t) => s + t.basis, 0);
              if (totalBasis <= 0) break;
              let progressed = false;
              for (const t of tierState) {
                if (remaining <= 1e-9) break;
                if (t.basis <= 0) continue;
                const take = Math.min(
                  (remaining * t.basis) / totalBasis,
                  t.basis,
                );
                if (take > 0) {
                  t.basis -= take;
                  remaining -= take;
                  progressed = true;
                }
              }
              if (!progressed) break;
            }
            taxableBasisDollars = tierState.reduce((s, t) => s + t.basis, 0);
          } else {
            // The entire-pool exception (S-5) in the single
            // pool too: a gift that takes the whole pool
            // takes all of its basis with it.
            taxableBasisDollars =
              removed >= taxable
                ? 0
                : Math.max(0, taxableBasisDollars - parcelBasis);
          }
        } else if (tiersActive && tierState) {
          const frac = removed / taxable;
          for (const t of tierState) {
            t.bal -= t.bal * frac;
            t.basis = Math.max(0, t.basis - t.basis * frac);
          }
          taxableBasisDollars = tierState.reduce((s, t) => s + t.basis, 0);
        } else {
          taxableBasisDollars = Math.max(
            0,
            taxableBasisDollars - removed * (taxableBasisDollars / taxable),
          );
        }
      }
      // The gift outflow is a non-spending pool debit: the
      // sleeve shrinks by the cash the removal took (the cash
      // tier's new balance in tiers mode — the tier ledger
      // above already moved; in the single pool the debit is
      // attributed to the non-cash portion first).
      if (spendCashPct > 0 && sleeveDollars > 0) {
        if (tierState != null && cashTierIndex >= 0) {
          sleeveDollars = Math.max(0, tierAt(tierState, cashTierIndex).bal);
        } else if (taxable > 0) {
          const removedGift =
            taxable -
            Math.max(0, taxable - (inputs.giftOutflowAmount ?? 0));
          sleeveDollars = Math.max(
            0,
            sleeveDollars -
              Math.max(0, removedGift - Math.max(0, taxable - sleeveDollars)),
          );
        }
      }
      taxable = Math.max(0, taxable - (inputs.giftOutflowAmount ?? 0));
      giftOutflowApplied = true;
    }
    // TAXABLE YIELDS: this year's dividend and interest income
    // — each yield % × the taxable balance the year opens with
    // (post-gift, when a gift outflow applies). Fixed for the
    // year before any fill or settlement runs: yield income is
    // mandatory income, priced inside every pricing of the year
    // (the fill base, every settlement, the harvest predicate,
    // the marginal reprice), so the year's discretionary income
    // shrinks around it. The yield cash itself is reinvested:
    // the settlement adds it to the basis ledger (see
    // settleYear), and the balance's growth stays the full
    // expected return — the yields are a component of that
    // return, never growth on top of it. The `?? 0` below is
    // reached only when no yield was entered AND no implied
    // estimate was resolved at input assembly (contract v136,
    // audit MUST M-1): planInputsFromSaved has already stood
    // the stored actuals' implied yield in for a blank field,
    // so a null here means no estimate exists for that line.
    const divYieldPct = Math.max(0, inputs.taxableDividendYieldPct ?? 0);
    const intYieldPct = Math.max(0, inputs.taxableInterestYieldPct ?? 0);
    const dividendIncome =
      divYieldPct > 0 ? r2((taxable * divYieldPct) / 100) : 0;
    const interestIncome =
      intYieldPct > 0 ? r2((taxable * intYieldPct) / 100) : 0;
    const yieldTotal = dividendIncome + interestIncome;
    // QUALIFIED SPLIT (contract v138, audit SHOULD S-1): the
    // year's dividend income is split by the plan's qualified
    // share — the share (threaded from the household's stored
    // return actuals at input assembly; absent / null = 100%)
    // prices on the gains stack as qualified dividends, and
    // the remainder prices on the ordinary stack as
    // non-qualified dividends, so the total is counted once,
    // exactly as the single-year pricer splits its entered
    // pair. The split is fixed for the year beside the yields
    // themselves, so the fill base, every settlement pricing,
    // and the harvest predicate all price the same character.
    const dividendQualifiedPct = Math.min(
      100,
      Math.max(0, inputs.taxableDividendQualifiedPct ?? 100),
    );
    const qualifiedDividendIncome = r2(
      (dividendIncome * dividendQualifiedPct) / 100,
    );
    const nonQualifiedDividendIncome = r2(
      dividendIncome - qualifiedDividendIncome,
    );
    // Gift what-if counterfactual sale gain (baseline gift
    // comparison runs only): this year's injected long-term
    // gain, added to every pricing of the year alongside the
    // gains the year's own draws realize.
    const injectedLtcg =
      inputs.saleGainAge != null && age === inputs.saleGainAge
        ? Math.max(0, inputs.saleGainAmount ?? 0)
        : 0;
    // BASIS STEP-UP FOR THE COUNTERFACTUAL SALE (Round-7
    // Build 3, N-2): the synthetic sale is a real sale for
    // basis purposes. The sold shares' basis is retired and
    // the sale proceeds — which stay in the pool — carry a
    // basis equal to the sale value, so the pool's basis
    // dollars rise by exactly the gain the sale realizes.
    // Applied at the start of the sale year (the gift
    // outflow's timing), before the year's settlement mirrors
    // are captured, so no later sale or draw — including the
    // sale year's own tax payment — can realize that
    // appreciation again. With basis tiers the step-up lands
    // with the harvest's own mechanics (stepUpTiers: the
    // lowest-basis-ratio tiers first, capped at each tier's
    // unrealized gain); in the single pool it is capped at
    // the balance, holding the 0 ≤ basis ≤ balance invariant.
    // On the legacy (blank-basis) path there is no drift
    // ledger to step up and the flat gain rate prices no
    // drifted gains, so nothing moves there.
    if (driftOn && injectedLtcg > 0 && taxable > 0) {
      if (tiersActive && tierState) {
        stepUpTiers(tierState, injectedLtcg);
        taxableBasisDollars = tierState.reduce((s, t) => s + t.basis, 0);
      } else {
        taxableBasisDollars = Math.min(
          Math.max(0, taxable),
          taxableBasisDollars + injectedLtcg,
        );
      }
    }
    // Education expenses (T6): this year's entered students
    // — the plan's per-student, per-year entries for THIS
    // calendar year only. They ride the fill base and every
    // settlement pricing below, so the fill, the settlement,
    // and the final pricing can never disagree about the
    // year's credits (the credits phase out on the year's
    // AGI, so a trial conversion prices its own shrunken
    // credit). Empty in every year with no entry — and for
    // a plan with no entries at all the key is simply the
    // empty list, which educationCreditsFor prices as none.
    const eduStudentsYear = (inputs.educationStudents ?? []).filter(
      (e) => e.year === year,
    );
    // The fill base: the year's non-conversion income, priced
    // with conversion = 0. The convergence loop below re-solves
    // against copies of this base carrying the realized gains /
    // extra pre-tax draw a settlement produced.
    const fillBase: PriceYearInput = {
      calendarYear: year,
      filingStatus: effFilingStatus,
      agePrimary: priceAgePrimary,
      ageSpouse: priceAgeSpouse,
      otherOrdinary: inputs.otherOrdinaryAnnual,
      rmd,
      conversion: 0,
      extraPreTaxDraw: 0,
      ssBenefits,
      taxExemptInterest: inputs.taxExemptInterestAnnual,
      // The fill base's gains are the injected sale gain
      // alone, netted through the year's loss ledger exactly
      // as every later pricing nets its own trial total.
      ...ledgerFields(injectedLtcg),
      interestIncome,
      qualifiedDividends: qualifiedDividendIncome,
      ordinaryDividends: nonQualifiedDividendIncome,
      inflationPct: inputs.inflationPct,
      stateRatePct: inputs.stateRatePct,
      residenceState: inputs.residenceState ?? null,
      // Itemized deductions (T5): the plan's four components
      // ride every pricing of the year, exactly as entered.
      itemizedMortgageInterest: inputs.itemizedMortgageInterest,
      itemizedSaltPaid: inputs.itemizedSaltPaid,
      itemizedCharitable: inputs.itemizedCharitable,
      itemizedOther: inputs.itemizedOther,
      // Education expenses (T6): this year's students.
      educationStudents: eduStudentsYear,
    };
    // The preserve-pre-tax reserve room: how much of the
    // post-RMD combined pre-tax balance may still convert
    // without the post-conversion balance falling below the
    // floor. Infinity when no reserve is set (the pre-reserve
    // behavior, bit for bit).
    const preserveFloor = Math.max(0, inputs.preservePretax ?? 0);
    const preserveRoom =
      preserveFloor > 0 ? Math.max(0, pretaxAfterRmd - preserveFloor) : Infinity;
    let additional = 0;
    if (yearCeilings && inWindow && pretaxAfterRmd > 0 && !bunchZero && !eraZeroFill && !forceZeroConversion) {
      const target = fillConversion({
        base: fillBase,
        ceilings: yearCeilings,
        maxConversion: pretaxAfterRmd + already,
        acaCliff: acaCliffDollars,
        guardrailTargetPct,
      });
      additional = Math.max(
        0,
        Math.min(target - already, pretaxAfterRmd, preserveRoom),
      );
    }
    // Total conversion income priced this year (already + new).
    // Mutable: the convergence loop may shrink `additional` (and
    // therefore the total) until the FINAL settled year respects
    // every switched-on ceiling.
    let conversion = already + additional;

    // IRMAA paid THIS year: set by MAGI two years ago, charged per
    // person on Medicare this year, at this year's law row. After
    // a death only the survivor is charged. The spouse counts as
    // on Medicare from her ACA end age (she is on the marketplace,
    // not Medicare, before it); the primary's own start stays 65.
    // When the survivor IS the spouse (the primary died), her
    // start is that same end age; when the survivor is the
    // primary it stays 65.
    const personsOnMedicare = isSurvivorYear
      ? survivorAge != null &&
        survivorAge >= (survWho === "primary" ? spouseAcaEndAge : 65)
        ? 1
        : 0
      : (age >= 65 ? 1 : 0) +
        (spouseAge != null && spouseAge >= spouseAcaEndAge ? 1 : 0);
    // HEALTH PREMIUM TERM (build v208): the year's Medicare
    // base premium — the entered per-person amount × the
    // persons on Medicare this year (the IRMAA count just
    // above). $0 when the per-person amount is not entered.
    const healthMedicarePremium =
      healthMedicarePerPersonDollars != null
        ? r2(healthMedicarePerPersonDollars * personsOnMedicare)
        : 0;
    const healthGrossYear = r2(healthGrossAca + healthMedicarePremium);
    let irmaaPaid = 0;
    let irmaaPaidTier: number | null = null;
    // The lookback entry for this premium year: the MAGI
    // priced two years ago AND the filing status that
    // year's return was filed under (Build E). The tier is
    // graded on the LOOKBACK year's status — a joint return
    // is graded on the joint table even when the premium
    // year is a survivor year filed single (SSA POMS
    // HI 01101.010 / HI 01101.020; 20 CFR 418.1135). The
    // tier table and premium amounts remain the PREMIUM
    // year's law row, exactly as before. This prices SSA's
    // default determination; a life-changing-event
    // redetermination (Form SSA-44, e.g. after a spouse's
    // death) is not modeled.
    const lookbackEntry = lookbackByYear.get(year - 2);
    if (personsOnMedicare > 0 && lookbackEntry != null) {
      const law = lawForYear(year);
      const tier = irmaaTierFor(
        lookbackEntry.magi,
        lookbackEntry.filingStatus,
        law,
        year,
        inputs.inflationPct,
      );
      irmaaPaidTier = tier;
      irmaaPaid = r2(irmaaAnnualPerPerson(tier, law) * personsOnMedicare);
    }
    // LOOKBACK AVAILABILITY (Engine Review 6, E6-S1): the
    // surcharge is KNOWN exactly when nobody is on Medicare
    // (no surcharge is due) or a lookback entry exists. When
    // someone is on Medicare and the entry is missing,
    // irmaaPaid stays $0 — and that $0 is UNKNOWN, not a
    // computed $0: the year is recorded on the missing list
    // (plan summary) and warned on below, and lifetimeIrmaa
    // excludes the unknown amount rather than trusting it.
    const irmaaSurchargeKnown =
      personsOnMedicare === 0 || lookbackEntry != null;
    if (personsOnMedicare > 0 && lookbackEntry == null) {
      irmaaLookbackMissingYears.push(year);
    }

    // Price the year at any (gains, extra pre-tax draw,
    // conversion) combination — the settlement's workhorse.
    const priceWith = (ltcg: number, extra: number, conv: number) =>
      priceYear({
        calendarYear: year,
        filingStatus: effFilingStatus,
        agePrimary: priceAgePrimary,
        ageSpouse: priceAgeSpouse,
        otherOrdinary: inputs.otherOrdinaryAnnual,
        rmd,
        conversion: conv,
        extraPreTaxDraw: extra,
        ssBenefits,
        taxExemptInterest: inputs.taxExemptInterestAnnual,
        // The year's own realized gains plus any injected
        // counterfactual sale gain (0 on every non-gift run),
        // netted through the year's loss ledger.
        ...ledgerFields(ltcg + injectedLtcg),
        // The year's fixed yield income rides every pricing
        // (see the yield computation above the fill base).
        interestIncome,
        qualifiedDividends: qualifiedDividendIncome,
        ordinaryDividends: nonQualifiedDividendIncome,
        inflationPct: inputs.inflationPct,
        stateRatePct: inputs.stateRatePct,
        residenceState: inputs.residenceState ?? null,
        // Itemized deductions (T5): the same four components
        // the fill base carries, so the fill, every settlement
        // round, and the final pricing can never disagree
        // about the year's deduction.
        itemizedMortgageInterest: inputs.itemizedMortgageInterest,
        itemizedSaltPaid: inputs.itemizedSaltPaid,
        itemizedCharitable: inputs.itemizedCharitable,
        itemizedOther: inputs.itemizedOther,
        // Education expenses (T6): the same students the
        // fill base carries — this year's entries only.
        educationStudents: eduStudentsYear,
      });
    // The year's starting basis dollars (post-gift). The
    // settlement below is pure in its argument and re-runs
    // from the year's starting balances, so every candidate
    // settlement's drift mirror starts from this same figure.
    const basisYearStart = taxableBasisDollars;
    // Flexible spending: the year's uncut need and its
    // effective (possibly cut) need, computed ONCE before
    // settlement opens — a year-level constant every
    // candidate settlement of the year prices against, so
    // the settlement fixed-point is untouched (the flex
    // decision feeds nothing back into its own inputs).
    const spendNeedBase = age >= inputs.retirementAge ? inputs.annualSpending : 0;
    // HEALTH PREMIUM TERM (ChatGPT SHOULD-6): the premium gate
    // is the RETIREMENT status alone — a retired year carries
    // its entered premium even when its non-health spending is
    // $0. (Before: the gate read spendNeedBase > 0, so a retired
    // year with explicit $0 spending dropped the premium while
    // the credit — priced independently of spending — was kept.)
    const retiredYear = age >= inputs.retirementAge;
    const spendNeedYear = flexSpendingNeed(spendNeedBase, priorYearReturnPct, inputs.flexCutPct, inputs.flexFloorPct);
    // Settle one candidate additional conversion from the
    // year's STARTING balances: price the year, pay its tax
    // from the chosen source, draw spending in the year's
    // effective draw order, then re-price with the realized
    // gains / extra pre-tax draw those payments and draws
    // created. Pure in `additionalArg` — the convergence loop
    // below re-runs it from the same starting balances until
    // the FINAL priced figures respect every switched-on
    // ceiling. `pretaxDrawCapArg`, when passed, additionally
    // bounds the pre-tax spending draw (the cliff-cap
    // convergence below re-settles with smaller caps when the
    // settled gains still carry the year over the cliff).
    //
    // SETTLEMENT ITERATION (FIX 1): one round of the settlement
    // (settleRound) takes the income its own TAX-CHANNEL debits
    // create as an input — `fbGainsIn` (realized gains on the
    // Taxable sales that pay tax beyond the priced channels:
    // the reprice-delta sale and the unpaid-tax debits' Taxable
    // leg) and `fbPretaxIn` (the pre-tax debits those same
    // channels take, which are ordinary distributions). Those
    // debits' income cannot be priced by the round that takes
    // them (the tax they pay is computed before they happen),
    // so settleYear below re-runs the round with the income
    // the previous round's debits created fed back into every
    // pricing, until the assumed feedback and the created
    // feedback agree to the cent — the fixed point where the
    // priced income, the tax due, and the debits taken are the
    // same year's. Round 1 assumes $0 feedback and is the
    // pre-fix settlement bit for bit; a year whose tax channels
    // create no unpriced income converges in that one round.
    const settleRound = (
      additionalArg: number,
      pretaxDrawCapArg: number | undefined,
      fbGainsIn: number,
      fbPretaxIn: number,
      // ROTH EARNINGS FEEDBACK (Engine Review C9, Build 2 —
      // W3): the Roth earnings income the previous round's
      // TAX-DEBIT legs created (debitUnpaid's Roth leg) —
      // the feedback the settlement iteration prices, exactly
      // like fbPretaxIn. The SPENDING draws' Roth earnings
      // are NOT feedback: they are this round's own draws,
      // priced directly in the reprice below (like extraDraw).
      fbRothIn: number,
      // HSA FEEDBACK (Engine Review C9, Build 4 — W2-D1):
      // the HSA distribution income the previous round's
      // TAX-DEBIT legs created (debitUnpaid's HSA leg) —
      // the feedback the settlement iteration prices,
      // exactly like fbPretaxIn / fbRothIn. A non-qualified
      // HSA distribution is ordinary income in full, so the
      // whole distribution feeds back (not only the part
      // that paid the bill). The SPENDING draws never touch
      // the HSA, so there is no spending-draw HSA income
      // priced directly in the reprice below.
      fbHsaIn: number,
      // ACA premium reconciliation (build v135): the
      // premium credit this round ASSUMES when it sizes the
      // year's spending need (the year-level settleYear driver
      // iterates it to a fixed point against the credit the
      // round's own final pricing creates, exactly as it
      // iterates the gains / pre-tax feedback inside
      // settleYearOnce). Read only when premiumReconcile.
      fbCreditIn: number,
    ) => {
      const conv = already + additionalArg;
      // BASIS-DRIFT pricing rate for this settlement's draws:
      // the gain share of a dollar drawn from Taxable is
      // 1 − (basis $ ÷ balance) at the year's start. Pro-rata
      // outflows preserve that ratio, so one rate prices every
      // draw the settlement makes; inflows and growth move it
      // only between years. On the legacy (blank-basis) path
      // the rate is the flat gainPct, bit-identically.
      const startRatio = taxable > 0 ? basisYearStart / taxable : 0;
      const drawGainRate = driftOn ? 1 - startRatio : gainPct;
      let priced = priceWith(fbGainsIn, fbPretaxIn + fbRothIn + fbHsaIn, conv);
      let federalTax = priced.federalTax;
      let stateTax = priced.stateTax;

      // ACA PREMIUM RECONCILIATION (build v135): the
      // year's effective spending need — the (flex-adjusted)
      // base need with the embedded premium swapped for the
      // year's ACTUAL net premium at the assumed credit
      // (benchmark − fbCreditIn). With the initial assumption
      // (premiumInitialCredit) this is the base need verbatim;
      // as settleYear iterates the assumption to the credit
      // the year actually prices, an over-cliff year (credit
      // $0) funds the full benchmark premium on top of the
      // non-healthcare part, and a high-credit year funds
      // correspondingly less. Floored at $0: a premium swap
      // can never make a year's need negative. Off (no
      // embedded premium separated, or no credit priced this
      // year) the need is the base need verbatim.
      // HEALTH PREMIUM TERM (build v208): when the term is
      // active instead, the need is the base need PLUS the
      // year's net health premium at the assumed credit —
      // the Medicare base premium in full, and the
      // marketplace gross less the assumed credit (capped at
      // the gross) — charged in retired years (a working year
      // charges $0), whatever the year's non-health spending
      // is — even $0 (ChatGPT SHOULD-6: the gate is the
      // retirement status, retiredYear, not spendNeedBase > 0).
      const spendNeed = premiumReconcile
        ? Math.max(
            0,
            r2(
              spendNeedYear -
                premiumEmbeddedDollars +
                Math.max(0, benchmark - fbCreditIn),
            ),
          )
        : healthActive && retiredYear
          ? r2(
              spendNeedYear +
                healthMedicarePremium +
                (healthAcaThisYear
                  ? Math.max(
                      0,
                      healthGrossAca - Math.min(fbCreditIn, healthGrossAca),
                    )
                  : 0),
            )
          : spendNeedYear;
      /* Cash in counts tax-exempt interest: it is cash the
         household receives (municipal-bond interest), just
         not taxable — so it funds spending exactly like the
         RMD, Social Security, and other ordinary income, and
         leaving it out oversold Taxable by the tax-exempt
         amount. The Playground pricer already counts it as
         cash; the march must agree. It is NOT yield: the
         dividend/interest yield is reinvested, while this is
         a separate entered annual amount, received as cash. */
      const cashIn =
        rmd +
        ssBenefits +
        inputs.otherOrdinaryAnnual +
        inputs.taxExemptInterestAnnual;
      const surplusCash = Math.max(0, cashIn - spendNeed);
      let spendDeficit = Math.max(0, spendNeed - cashIn);

      const taxDue = federalTax + stateTax + irmaaPaid;
      const taxFromCash = Math.min(taxDue, surplusCash);
      let taxRemaining = taxDue - taxFromCash;
      let fromTaxable = 0;
      let withheld = 0;
      if (taxRemaining > 0) {
        if (inputs.payTaxFrom === "taxable") {
          fromTaxable = Math.min(
            taxRemaining,
            Math.max(0, taxable - inputs.protectMinTaxable),
          );
          withheld = taxRemaining - fromTaxable;
        } else {
          withheld = taxRemaining;
        }
      }
    // Pre-59½: tax withheld from a conversion is itself an early
    // distribution — 10% penalty on the withheld amount (the piece
    // Boldin skips; it bites in this household's first window
    // years, retiring at 57). The penalty is itself part of the
    // withheld distribution, so it is grossed up: penalty =
    // 10% × (tax withheld + penalty), i.e. withheld / 9 — but
    // ONLY for the portion of the withheld amount the year's
    // conversion actually absorbs (distributes). Any overflow
    // the conversion cannot absorb is paid by debiting Taxable
    // below the floor → Pre-tax → Roth (a brokerage / account
    // payment, not an early distribution), so it carries tax
    // only, no penalty. When the grossed-up distribution would
    // exceed the conversion itself, the conversion is exhausted:
    // the whole conversion is the distribution, penalty = 10%
    // of it, the tax it pays is the other 90%, and the rest of
    // the tax due overflows penalty-free.
      let penalty = 0;
      let overflowTax = 0;
      let withheldFromConversion = withheld;
      // The early-withholding penalty runs on the conversion
      // OWNER's age: the primary's while both spouses are alive
      // (conversions draw his balance first), the survivor's
      // once the balances are combined.
      const convOwnerAge = survCombined ? (survivorAge ?? age) : age;
      // HSA OWNER AGE (Engine Review C9, Build 4 — W2-D1;
      // core engine review 2026-11-21, S-4): the age the
      // §223(f)(4) additional-tax gate reads. The engine
      // carries a SINGLE HSA balance (hsaStart) with no
      // owner split; inputs.hsaOwner names whose pool it is
      // for this gate alone. Absent / null (not established)
      // keeps the legacy convention exactly — the primary's
      // age while both spouses are alive, the survivor's
      // once the balances are combined — so an untouched
      // plan prices bit-identically. "spouse" gates on the
      // spouse's age before the combination (the primary's
      // when no spouse birth year is entered — never an
      // invented age); after the combination the survivor
      // owns the combined pool either way, so survivor
      // years gate on the survivor's age regardless of the
      // entered owner.
      const hsaOwnerAge = survCombined
        ? (survivorAge ?? age)
        : inputs.hsaOwner === "spouse"
          ? (spouseAge ?? age)
          : age;
      // RULE-OF-55 SHELTER (C9 Build 1 fix 1 — MUST 2): the
      // withheld part of a conversion is a distribution from
      // the distributing plan, so §72(t)(2)(A)(v) shelters it
      // up to the conversion's eligible share — the part of
      // the conversion sourced from eligible employer-plan
      // dollars, which the engine routes eligible-first (the
      // conversion debit below takes eligible dollars first
      // within each owner's pool). The share is measured
      // against the post-RMD ledger, before the conversion
      // debits it, with the SAME separation gate the
      // spending-draw shelter below applies (shelterP /
      // shelterS): a separation age under 55 never shelters,
      // 55+ shelters only from that age on, null shelters at
      // face value; an unanswered owner (null ledger)
      // shelters $0 — the landing default, penalty as before.
      // The conversion draws primary-first, so the share is
      // the primary's eligible part of his portion plus the
      // spouse's eligible part of hers.
      const shelterForConv = (
        elig: number | null | undefined,
        sep: number | null | undefined,
        ownerAge: number | null,
      ): number => {
        if (elig == null) return 0;
        if (sep != null && (sep < 55 || ownerAge == null || ownerAge < sep))
          return 0;
        return elig;
      };
      const convFromP = Math.min(
        additionalArg,
        Math.max(0, pretaxPAfterRmd),
      );
      const convFromS = Math.max(0, additionalArg - convFromP);
      const convEligShare =
        Math.min(
          convFromP,
          shelterForConv(
            eligPAfterRmd,
            inputs.separationAgePrimary,
            age,
          ),
        ) +
        Math.min(
          convFromS,
          shelterForConv(
            eligSAfterRmd,
            inputs.separationAgeSpouse,
            spouseAge,
          ),
        );
      // The eligible share the opening withholding has NOT
      // consumed — the top-up below shelters in what is left
      // of it (the withheld distribution is sourced
      // eligible-first, so the opening distribution consumes
      // the share first).
      let convEligShelterRemaining = convEligShare;
      if (withheld > 0 && convOwnerAge < 59.5) {
        const g = grossUpWithheld(withheld, convEligShare, additionalArg);
        penalty = g.penalty;
        withheldFromConversion = g.total;
        overflowTax = r2(withheld - g.tax);
        convEligShelterRemaining = Math.max(0, convEligShare - g.total);
      } else {
        overflowTax = Math.max(0, withheld - additionalArg);
        withheldFromConversion = Math.min(withheld, additionalArg);
        convEligShelterRemaining = Math.max(
          0,
          convEligShare - withheldFromConversion,
        );
      }
      const rothIn = Math.max(0, additionalArg - withheldFromConversion);

      // The conversion leaves the per-spouse balances primary-
      // first, spouse second (the sourcing rule): while both
      // spouses are alive his RMD clock binds first, so his
      // balance converts first; once combined, the whole pool
      // already sits on the survivor's side and the same
      // primary-then-spouse debit order reaches it there.
      let pretaxBalP = pretaxPAfterRmd;
      let pretaxBalS = pretaxSAfterRmd;
      // RULE-OF-55 (C9 Build 1): this settlement's own copy of
      // the year-start eligible ledger (the settlement is pure
      // and re-run, so each candidate works on a fresh copy and
      // only the kept settlement's copy is committed below —
      // probing settlements can never move the ledger, exactly
      // like the basis mirror above). null = that owner's
      // eligibility is unanswered — no ledger, no shelter.
      let eligBalP = eligPAfterRmd;
      let eligBalS = eligSAfterRmd;
      // Every pre-tax outflow consumes the eligible dollars
      // FIRST within that owner's pool (eligible-first, mirroring
      // the primary-first sourcing): the RMD already did so
      // above (eligPAfterRmd / eligSAfterRmd), and the
      // conversion, the tax-payment debits, and the spending
      // draw below do the same. The ledger tracks the dollars;
      // whether a draw may SHELTER in them is the gate below,
      // not the debit order.
      const debitEligP = (amount: number) => {
        if (eligBalP != null) eligBalP = Math.max(0, eligBalP - amount);
      };
      const debitEligS = (amount: number) => {
        if (eligBalS != null) eligBalS = Math.max(0, eligBalS - amount);
      };
      // The eligible dollars a draw from this owner may shelter
      // in THIS year — 0 when the separation gate fails: a
      // separation age under 55 never shelters (the separation
      // does not qualify under the Rule of 55), and a separation
      // age of 55+ shelters only from that age on (a
      // distribution before the owner separates is not a
      // separation distribution). A null separation age leaves
      // the entered balance to shelter at face value. The
      // caller passes the owner's own whole-year age.
      const shelterP = (ownerAge: number): number => {
        if (eligBalP == null) return 0;
        const sep = inputs.separationAgePrimary;
        if (sep != null && (sep < 55 || ownerAge < sep)) return 0;
        return eligBalP;
      };
      const shelterS = (ownerAge: number): number => {
        if (eligBalS == null) return 0;
        const sep = inputs.separationAgeSpouse;
        if (sep != null && (sep < 55 || ownerAge < sep)) return 0;
        return eligBalS;
      };
      // The spending-draw penalty this round prices, and
      // whether it priced a draw on unanswered eligibility —
      // accumulated in the draw loop below, paid after the
      // reprice (the penalty is a tax liability, not spending).
      let spendPenalty = 0;
      let spendEligUnknown = false;
      {
        const fromP = Math.min(additionalArg, Math.max(0, pretaxBalP));
        pretaxBalP -= fromP;
        pretaxBalS -= additionalArg - fromP;
        debitEligP(fromP);
        debitEligS(additionalArg - fromP);
      }
      let rothBal = roth + rothIn;
      // ROTH LEDGERS (Engine Review C9, Build 2 — W3): this
      // settlement's own copies of the year-start ledgers
      // (the settlement is pure and re-run, so each candidate
      // works on a fresh copy and only the kept settlement's
      // copies are committed below — probing settlements can
      // never move the ledger, exactly like the eligible
      // ledger above). The conversion appends a lot to each
      // converting owner's IRA ledger: lot amount = the
      // amount actually reaching Roth after withholding
      // (rothIn), split primary-first by the conversion's
      // per-owner shares (convFromP / convFromS); a lot for
      // the same year as an opening lot merges into it. All
      // taxable (the conversion was pre-tax money; no
      // non-deductible-basis input exists yet). The
      // `already`-conversion creates NO lot — its money is
      // already in Roth at year start. A lot appended here is
      // known by construction — its amount and year are the
      // march's own — so on a ledger whose opening
      // composition was entered, a same-year conversion
      // withdrawn the same year prices its penalty (never
      // flagged unknown). On a ledger whose opening
      // composition was NOT entered, the new lot sits
      // FIFO-behind unknown opening dollars and the debit's
      // unknown path prices the whole draw $0 + flag without
      // consuming it (see the note at the append below) —
      // even when the draw provably exceeds the unknown
      // opening dollars, the determinable lot penalty goes
      // unpriced by the landing default. The appended lots are kept as
      // references (appendedLotP / appendedLotS) so the
      // top-up below can shrink them: the top-up is a
      // withholding OUT OF the conversion, so it reduces the
      // new lot, never an older lot.
      let sRothLedP = cloneRothOwnerLedger(rothLedP);
      let sRothLedS = cloneRothOwnerLedger(rothLedS);
      let appendedLotP: { year: number; taxable: number; nontaxable: number } | null = null;
      let appendedLotS: { year: number; taxable: number; nontaxable: number } | null = null;
      // APPENDED-LOT AMOUNTS (Engine Review core 2026-11-21,
      // Build 1 fix round 3 — MUST-C3-1/C3-2): the amount
      // actually appended to each owner's IRA ledger this
      // round — the rothIn share, net of the opening
      // withholding and excluding the already-converted
      // amount (rothIn derives from additionalArg only, so
      // the YTD dollars never enter it). Published on the
      // settlement result and the year detail, so the
      // optimizer's state advance appends this net amount
      // instead of the gross funding.conversion.
      let appendedLotAmtP = 0;
      let appendedLotAmtS = 0;
      if (rothIn > 0) {
        const shareP = additionalArg > 0 ? (rothIn * convFromP) / additionalArg : rothIn;
        const shareS = Math.max(0, rothIn - shareP);
        appendedLotAmtP = shareP;
        appendedLotAmtS = shareS;
        const appendLot = (
          led: RothOwnerLedger,
          share: number,
        ): { year: number; taxable: number; nontaxable: number } | null => {
          if (share <= 0) return null;
          const existing = led.ira.lots.find((l) => l.year === year);
          if (existing) {
            // Full precision, like the balance beside it: the
            // lot's dollars and the balance's dollars are the
            // SAME dollars, so a draw that consumes the lot
            // leaves exactly $0 — and a $0 balance reads as
            // known (the $0-known test) instead of leaving
            // sub-cent dust that flags the next year unknown.
            // The debit r2's the penalty and income it prices,
            // so the lot's internal precision never leaks into
            // a priced figure.
            existing.taxable = existing.taxable + share;
            return existing;
          }
          const lot = { year, taxable: share, nontaxable: 0 };
          led.ira.lots.push(lot);
          led.ira.lots.sort((a, b) => a.year - b.year);
          return lot;
        };
        appendedLotP = appendLot(sRothLedP, shareP);
        appendedLotS = appendLot(sRothLedS, shareS);
        // The BALANCE carries full precision — exactly like
        // the scalar rothBal beside it (roth + rothIn,
        // unrounded). Rounding the ledger balance here while
        // the scalar stays unrounded drifts the committed
        // balance by sub-cents per conversion year, and the
        // drift crosses a half-cent boundary on
        // conversion-heavy marches (the gate caught it:
        // Fill-12% rothEnd −1¢ from year 10, compare
        // endingRoth +1¢). The lot's taxable stays r2'd —
        // composition, not balance; the sub-cent slop flows
        // into the residual earnings by construction.
        sRothLedP.ira.balance = sRothLedP.ira.balance + shareP;
        sRothLedS.ira.balance = sRothLedS.ira.balance + shareS;
        // The appended lot does NOT make its ledger known:
        // the lot sits FIFO-BEHIND the unknown opening
        // dollars, and the debit's unknown path returns
        // before consuming any lot (see
        // debitRothAccountLedger) — by the landing default,
        // the whole draw prices $0 + flag even when it
        // provably exceeds the unknown tier and reaches this
        // lot, so the determinable lot penalty goes unpriced
        // (the known, flagged cost of the bit-identical
        // default, not something that "cannot be shown").
        // Only a ledger whose opening composition was entered
        // consumes its lots. The lot's dollars still count in
        // the balance and in the residual, and a later year
        // with the same unknown opening prices the same way —
        // the flag, never a silent $0. After an unknown
        // over-draw the lot can outlive the balance (phantom
        // lot — see the unknown branch); nothing recomputes
        // `known` from the balance mid-march, so it can never
        // price later.
      }
      // EARLIEST LOT YEAR (for fiveYearClockYear below): the
      // earliest conversion-lot year this settlement's
      // ledgers hold — opening lots plus any lot appended
      // above — captured BEFORE any debit consumes them: a
      // lot converted and withdrawn in the same year is gone
      // by year end, but its 5-year period still runs to
      // year + 5, and the display names it (the P2 case:
      // converted 2026, withdrawn 2026, clock 2031).
      const earliestRothLotYear = (() => {
        const yrs = [...sRothLedP.ira.lots, ...sRothLedS.ira.lots].map(
          (l) => l.year,
        );
        return yrs.length > 0 ? Math.min(...yrs) : null;
      })();
      // ROTH DRAW AGES (Engine Review C9, Build 2 — W3): the
      // age each ledger side draws on. While both spouses
      // are alive, each owner's own whole-year age. In a
      // survivor year the combined ledger sits on the
      // survivor's side and the SURVIVOR's age governs it;
      // the deceased's side is $0, so its age is null (the
      // debit skips a null-aged side — it holds nothing).
      // survWho names the DECEASED: "primary" died → the
      // spouse survives (side S); "spouse" died → the
      // primary survives (side P). In the death year itself
      // the balances are still separate and each owner's own
      // age governs (isSurvivorYear is false there).
      const rothAgeP = isSurvivorYear
        ? survWho === "spouse"
          ? survivorAge
          : null
        : age;
      const rothAgeS = isSurvivorYear
        ? survWho === "primary"
          ? survivorAge
          : null
        : spouseAge;
      let taxableBal = taxable - fromTaxable;
      // HSA (Engine Review C9, Build 4 — W2-D1): this
      // settlement's own copy of the year-start HSA balance
      // (the settlement is pure and re-run, so each candidate
      // works on a fresh copy and only the kept settlement's
      // copy is committed below — probing settlements can
      // never drain it, exactly like the balances beside
      // it). debitUnpaid's HSA leg debits this copy.
      let hsaBal = hsa;
      // YEAR FUNDING capture (display only — no priced figure
      // reads these trackers): the settlement's own funding
      // splits, accumulated as the debits below happen. The tax
      // channels start as the settlement computed them: Taxable
      // paid `fromTaxable` toward the tax bill (the payTaxFrom
      // channel, protect-minimum respected) and the conversion
      // withholding (including any penalty gross-up) is
      // pre-tax money applied to the same bill.
      let fundTaxTaxable = fromTaxable;
      let fundTaxPretax = withheldFromConversion;
      let fundTaxRoth = 0;
      // HSA (Engine Review C9, Build 4 — W2-D1): the HSA
      // amount this settlement applied to the tax bill (the
      // last-resort leg of debitUnpaid below). $0 unless the
      // earlier legs run out.
      let fundTaxHsa = 0;
      let fundSpendTaxable = 0;
      let fundSpendRoth = 0;
      // SETTLEMENT ITERATION: the income THIS round's
      // tax-channel debits create but this round's pricing
      // cannot include (it is computed before they happen) —
      // realized gains on the debits' Taxable sales and the
      // debits' pre-tax amounts. settleYear compares these
      // against the round's assumed feedback (fbGainsIn /
      // fbPretaxIn) and re-runs the round until they agree.
      let createdFbGains = 0;
      let createdFbPretax = 0;
      // ROTH EARNINGS FEEDBACK (Engine Review C9, Build 2 —
      // W3): createdFbRoth is the Roth earnings income the
      // TAX-DEBIT legs create (debitUnpaid's Roth leg) —
      // feedback for the settlement iteration, exactly like
      // createdFbPretax. rothSpendEarnings is the Roth
      // earnings income the SPENDING draws create — priced
      // directly in the reprice below, like extraDraw, never
      // feedback. spendRothUnknown is whether any Roth draw
      // this round priced on unentered composition. The
      // top-up below shrinks the appended conversion lots
      // (see appendedLotP / appendedLotS above).
      let createdFbRoth = 0;
      // HSA FEEDBACK (Engine Review C9, Build 4 — W2-D1):
      // createdFbHsa is the HSA distribution income the
      // TAX-DEBIT legs create (debitUnpaid's HSA leg) — the
      // whole distribution, ordinary income in full —
      // feedback for the settlement iteration, exactly like
      // createdFbPretax. hsaAddlTax is the §223(f)(4) 20%
      // additional tax the HSA leg's distributions carry
      // before 65 — accumulated per leg, scored into
      // `penalty` at the round's return (funded by the
      // leg's own gross-up, never paid a second time).
      let createdFbHsa = 0;
      let hsaAddlTax = 0;
      let rothSpendEarnings = 0;
      let spendRothUnknown = false;

      // BASIS-DRIFT mirror (drift runs only; every helper is a
      // no-op on the legacy path): basisBal tracks the basis
      // dollars through each movement of taxableBal below.
      // basisOut(amount) must be called with the balance still
      // undiminished — it reduces the basis pro-rata at the
      // ratio in force at that moment. basisIn(amount) raises
      // the basis dollar-for-dollar (after-tax money in).
      let basisBal = basisYearStart;
      // BASIS TIERS settlement mirror: this settlement's own
      // copy of the year-start tier ledger (the settlement is
      // pure and re-run, so each candidate works on a fresh
      // copy and only the kept settlement's copy is committed
      // below — probing settlements can never move the ledger).
      // Sales consume the copy HIGHEST basis ratio first.
      // pricedGains accumulates the gains of exactly the
      // channels the single pool prices — the tax payment from
      // Taxable and the spending draws (its taxableDrawn set);
      // the overflow debits and the reprice-delta payment
      // consume tiers by the same order rule, and the gains
      // their sales realize are NOT in pricedGains — they are
      // the round's created feedback (createdFbGains), which
      // the settlement iteration prices on the next round,
      // exactly their single-pool treatment.
      let sTiers: TierLedger[] | null = null;
      let pricedGains = 0;
      if (tiersActive && tierState) {
        sTiers = tierState.map((t) => ({ ...t }));
      }
      // SPEND-FROM-CASH settlement mirror: this settlement's
      // own copy of the year-start sleeve (the settlement is
      // pure and re-run, so each candidate works on its own
      // copy and only the kept settlement's sleeve is committed
      // below — probing settlements can never drain it).
      // sleeveDebit(amount, poolBefore) applies THE SLEEVE
      // INVARIANT's shrink for a NON-cash-spend pool debit of
      // `amount` taken while the pool stood at `poolBefore`:
      // in tiers mode it re-reads the cash tier's balance after
      // the debit's own tier sale (call it after that sale);
      // in the single pool the debit is attributed to the
      // pool's non-cash portion first, so only the part of
      // the debit beyond the non-cash remainder shrinks the
      // sleeve. A cash-spending debit does NOT go
      // through here — it shrinks the sleeve dollar-for-dollar
      // at its own step below.
      let sleeveBal = sleeveDollars;
      let cashSpendAmt = 0;
      const sleeveDebit = (amount: number, poolBefore: number) => {
        if (spendCashPct <= 0 || amount <= 0 || sleeveBal <= 0) return;
        if (sTiers && cashTierIndex >= 0) {
          sleeveBal = Math.max(0, tierAt(sTiers, cashTierIndex).bal);
        } else {
          // Single pool: the debit is attributed to the
          // pool's non-cash portion first (the pool model
          // defines no sale order of its own), so the sleeve
          // shrinks only by the part of the debit that
          // exceeds the non-cash remainder.
          const nonCash = Math.max(0, poolBefore - sleeveBal);
          sleeveBal = Math.max(0, sleeveBal - Math.max(0, amount - nonCash));
        }
      };
      if (driftOn && fromTaxable > 0) {
        if (sTiers) {
          pricedGains += sellFromTiers(sTiers, fromTaxable, "highest");
        } else {
          basisBal = Math.max(0, basisBal - fromTaxable * startRatio);
        }
      }
      // The tax channel's Taxable sale is a pool debit like any
      // other: the sleeve shrinks by the cash it took (the sale
      // above already moved the tiers copy when tiers are on).
      if (fromTaxable > 0) sleeveDebit(fromTaxable, taxable);
      // basisOut returns the gain the sale realizes under the
      // active model — with tiers, the tier sale's own gain;
      // in the single pool, the amount at the year's starting
      // gain rate (the same rate that prices taxableDrawn, so
      // a tax-channel sale is priced exactly like a draw).
      // Priced callers ignore the return; the tax-channel
      // callers (the unpaid-tax debits, the reprice-delta
      // payment) accumulate it as created feedback.
      const basisOut = (amount: number, priced = false): number => {
        if (amount <= 0) return 0;
        // Every pool debit through here also shrinks the cash
        // sleeve (see sleeveDebit): on the legacy path that is
        // the ONLY effect (the basis mirror is drift-only, the
        // sleeve is not); on the tiers path the sleeve re-read
        // must follow the tier sale, so it runs last in each
        // branch. taxableBal is still undiminished at every
        // call site, as the basis mirror itself requires.
        if (!driftOn) {
          sleeveDebit(amount, taxableBal);
          return r2(amount * drawGainRate);
        }
        if (sTiers) {
          const g = sellFromTiers(sTiers, amount, "highest");
          if (priced) pricedGains += g;
          sleeveDebit(amount, taxableBal);
          return g;
        }
        if (taxableBal <= 0) {
          basisBal = 0;
          sleeveDebit(amount, taxableBal);
          return r2(amount * drawGainRate);
        }
        basisBal = Math.max(0, basisBal - amount * (basisBal / taxableBal));
        sleeveDebit(amount, taxableBal);
        return r2(amount * drawGainRate);
      };
      const basisIn = (amount: number) => {
        if (!driftOn || amount <= 0) return;
        if (sTiers) {
          buyIntoTiers(sTiers, amount);
          return;
        }
        basisBal += amount;
      };

      // Every dollar of priced tax must leave some balance. Tax
      // that could not be paid from surplus cash / Taxable above
      // the protect-minimum was "withheld" above; the part of it
      // the year's (additional) conversion cannot absorb is debited
      // from Taxable below the protect-minimum floor, then from
      // Pre-tax, then Roth, then HSA (Engine Review C9,
      // Build 4 — W2-D1). UNPAID TAX (round-5 fix 1): when even
      // the HSA leg runs out, a remainder is still owed — the
      // debit returns it and the settlement accumulates it as
      // unpaidTax, reported on the year (funding.unpaidTax /
      // RothYear.unpaidTax) instead of being discarded. Before
      // this fix the remainder vanished here and the year's tax
      // read as fully paid.
      let unpaidTaxAmt = 0;
      // (Engine Review C3, NICE-1): the Taxable sales the tax
      // legs make beyond the priced draws — the reprice-delta
      // pay, the spending-draw penalty pay, and the unpaid-tax
      // debit's Taxable leg. The drift ledger removes their
      // basis at once (basisOut at each site below); the legacy
      // display's flat-% update reads this total so it removes
      // their basis too. Display-only: nothing priced reads it.
      let taxableTaxLegs = 0;
      const debitUnpaid = (amount: number): number => {
        let rest = amount;
        const fromT = Math.min(rest, Math.max(0, taxableBal));
        // The Taxable leg's sale gains and the pre-tax legs'
        // amounts are income this debit creates: created
        // feedback for the settlement iteration. The Roth
        // leg's EARNINGS portion is income too (Engine Review
        // C9, Build 2 — W3): the contribution / conversion
        // portions create none, but non-qualified earnings
        // do — they feed back as createdFbRoth below. The
        // HSA leg's WHOLE distribution is income (Engine
        // Review C9, Build 4 — W2-D1) — it feeds back as
        // createdFbHsa below.
        createdFbGains += basisOut(fromT);
        taxableBal -= fromT;
        rest -= fromT;
        fundTaxTaxable += fromT;
        taxableTaxLegs += fromT;
        const fromP = Math.min(rest, Math.max(0, pretaxBalP));
        pretaxBalP -= fromP;
        rest -= fromP;
        const fromS = Math.min(rest, Math.max(0, pretaxBalS));
        pretaxBalS -= fromS;
        rest -= fromS;
        fundTaxPretax += fromP + fromS;
        createdFbPretax += fromP + fromS;
        debitEligP(fromP);
        debitEligS(fromS);
        // RULE-OF-55 (C9 Build 1): the ledger moves (eligible-
        // first, like every pre-tax outflow) but NO penalty
        // attaches to these legs — a deliberate scope decision,
        // not an omission: they are tax-payment debits, and
        // penalizing them makes the penalty itself generate
        // further pre-tax distributions, a feedback the
        // settlement iteration was not designed for. See the
        // builder report / DATA-PLAN entry.
        if (rest > 0) {
          // ROTH ORDERING (Engine Review C9, Build 2 — W3):
          // the Roth leg is a distribution too, so it goes
          // through the ordering function (contributions →
          // conversion lots FIFO → earnings, primary first)
          // on this settlement's ledger copies — the "Roth
          // leg creates no income" comment above stays true
          // only for the contribution / conversion portions:
          // the earnings portion IS ordinary income, fed
          // back as created feedback (createdFbRoth) so the
          // next settlement round prices it and the year's
          // ACA / MAGI / IRMAA all see it. NO penalty is
          // priced on this leg — the same scope decision as
          // the pre-tax legs above (penalizing a tax payment
          // makes the penalty generate further distributions).
          // The unknown flag is set on the debit, not the
          // year: a tax-debit leg priced on unknown
          // composition is disclosed through the year's
          // rothBasisUnknown flag via the settlement's
          // return (see below).
          const out = debitRothLedgers(sRothLedP, sRothLedS, rest, {
            year,
            agePrimary: rothAgeP ?? age,
            ageSpouse: rothAgeS,
          });
          const fromR = out.drawn;
          rothBal = Math.max(0, rothBal - fromR);
          fundTaxRoth += fromR;
          rest -= fromR;
          createdFbRoth = r2(createdFbRoth + out.income);
          if (out.unknown) spendRothUnknown = true;
        }
        if (rest > 0) {
          // HSA (Engine Review C9, Build 4 — W2-D1): the
          // LAST-RESORT leg — after surplus cash, the
          // payTaxFrom channel, and Taxable, Pre-tax, and
          // Roth are exhausted. Before this leg the HSA was
          // never in the debit chain: the audit's forced-
          // exhaustion march left $611,944.97 of tax unpaid
          // while the HSA held $95,721.12 and kept growing.
          // A distribution to pay tax is NOT a qualified
          // medical expense, so it is ordinary income in
          // full — the whole distribution feeds back as
          // createdFbHsa, priced by the next settlement
          // round (the feedback channel, not a gross-up:
          // the income-tax rate on the distribution is
          // bracket-dependent, so no closed-form gross-up
          // is exact — the fixed point is). NO penalty is
          // priced on the income-tax part beyond the
          // additional tax below, and no HSA leg exists for
          // SPENDING draws (out of scope — the draw-order
          // question, qualified-medical-expense semantics).
          // §223(f)(4) ADDITIONAL TAX: a non-qualified
          // distribution before 65 carries 20% additional
          // tax on the distribution. It is grossed up HERE
          // — the distribution covers the bill it pays PLUS
          // its own additional tax (D = rest / 0.8, exact:
          // the rate is flat, unlike the income-tax rate) —
          // on the precedent of the conversion-withholding
          // gross-up (penalty = withheld / 9): the
          // additional tax joins `penalty` for scoring
          // (lifetime penalty, net cost, the funding row's
          // federal need) and is funded by the distribution
          // itself, never paid a second time. At 65+ the
          // additional tax does not apply (the §223(f)(4)
          // age-65 exception) and the leg distributes
          // exactly the bill. The gross-up converges
          // whenever the year's marginal rate is under 80%
          // (each round's extra distribution is the marginal
          // rate / 0.8 of the last — the same shape as the
          // pre-tax legs' under-100% condition); past that
          // the iteration keeps its best state and reports
          // non-convergence, exactly as the other legs do.
          // The owner age is hsaOwnerAge (the entered
          // owner's age while both spouses are alive —
          // the primary's when no owner is established,
          // the legacy convention — and the survivor's
          // once combined; see the hsaOwnerAge note).
          const hsaAvail = Math.max(0, hsaBal);
          if (hsaAvail > 0) {
            const addlRate = hsaOwnerAge < 65 ? 0.2 : 0;
            const want = addlRate > 0 ? rest / (1 - addlRate) : rest;
            const fromH = Math.min(want, hsaAvail);
            hsaBal -= fromH;
            // The bill this distribution covers is the
            // distribution less its own additional tax, in
            // FULL precision: rounding the additional tax
            // before this subtraction would leave sub-cent
            // dust in the bill coverage and the year's
            // funding identity would foot a cent off. The
            // scored additional tax below is rounded per leg
            // (the penalty's own rounding, like every other
            // penalty this settlement prices) — the sub-cent
            // gap between the scored figure and the exact
            // figure never enters a balance.
            const addl = r2(fromH * addlRate);
            hsaAddlTax = r2(hsaAddlTax + addl);
            fundTaxHsa += fromH;
            createdFbHsa = r2(createdFbHsa + fromH);
            rest -= fromH - fromH * addlRate;
          }
        }
        return Math.max(0, rest);
      };
      const unpayable = overflowTax;
      if (unpayable > 0) unpaidTaxAmt += debitUnpaid(unpayable);

      // SPEND-FROM-CASH: the cash sleeve pays its share of the
      // year's spending need FIRST — before the draw order
      // below runs — out of the pool's cash portion. The share
      // is pct% of the year's spending need, bounded by the
      // spending deficit the settlement actually has to fund
      // (cash income — RMD, Social Security, other ordinary —
      // already covers the rest of the need and is not drawn
      // from any account), by the sleeve remaining, and by the
      // pool balance on hand after the tax channel above (tax
      // payments are unchanged and keep their priority and
      // their order). The debit realizes NO gain and creates
      // NO income: in tiers mode it comes straight out of the
      // cash tier (balance and basis down together, the tier
      // being 100% basis); in the single pool the basis ledger
      // drops dollar-for-dollar (cash is 100% basis — the
      // zero-gain treatment) while pricedGains and
      // taxableDrawn, which price the REST of the year's
      // draws, never see it, so those draws keep the pool's
      // normal pro-rata basis behaviour. What it changes is
      // the deficit: the draw order funds only what remains,
      // and every re-settlement (the ceiling convergence, the
      // cliff draw-cap search) re-derives the same share from
      // the same starting sleeve, so the settlements compose.
      if (spendCashPct > 0 && spendDeficit > 0 && sleeveBal > 0) {
        const want = (spendNeed * spendCashPct) / 100;
        let take = Math.min(
          want,
          spendDeficit,
          sleeveBal,
          Math.max(0, taxableBal),
        );
        if (take > 0) {
          if (sTiers && cashTierIndex >= 0) {
            const t = tierAt(sTiers, cashTierIndex);
            take = Math.min(take, Math.max(0, t.bal));
            t.bal -= take;
            t.basis = Math.max(0, t.basis - take);
            sleeveBal = Math.max(0, t.bal);
          } else {
            if (driftOn) basisBal = Math.max(0, basisBal - take);
            sleeveBal = Math.max(0, sleeveBal - take);
          }
          if (take > 0) {
            taxableBal -= take;
            spendDeficit -= take;
            cashSpendAmt = take;
          }
        }
      }

      // Spending draws, in the year's effective draw order
      // (the RMD cash was already counted first, above). A draw
      // from Pre-tax is extra ordinary income for the year
      // (extraDraw, which the reprice below picks up); a draw
      // from Taxable realizes gains on the total amount drawn
      // from it. A pre-tax spending draw debits the primary's
      // balance first, then the spouse's — the same sourcing
      // order as conversions.
      //
      // ACA CLIFF CAP ON PRE-TAX SPENDING DRAWS: in an
      // ACA-active year whose strategy carries the ACA cliff
      // cap, the pre-tax spending draw is ALSO bounded by the
      // cliff — not only the conversion. Within-year precedence
      // for the cliff room (ACA MAGI rises exactly $1 per $1 of
      // conversion, pre-tax draw, or realized gain — the
      // Social Security taxable amount cancels out of ACA MAGI
      // — so the room arithmetic below is exact):
      //   1. Non-draw income first: other ordinary income,
      //      the year's taxable yield income (dividends and
      //      interest — mandatory, priced inside priceWith),
      //      tax-exempt interest, Social Security, and the RMD
      //      (forced — RMDs are never capped; if they alone
      //      breach the cliff, the pre-tax spending room is 0).
      //   2. The pre-tax spending draw next: capped at the room
      //      left by (1) plus the gains realized by any draws
      //      earlier in this year's draw order; the unmet need
      //      spills to the next buckets in the order.
      //   3. The conversion last: the fill solved it against
      //      the room before draws, and the convergence loop
      //      below re-solves it against the settled draw, so
      //      the conversion keeps only the room the capped draw
      //      leaves. Conversions stay capped exactly as before.
      // Tax-payment debits (withheld overflow, the reprice
      // delta) are NOT spending draws and are never capped.
      // With the cap off, or in a year with no ACA cliff to
      // cap at, the draw is uncapped — bit-identical to before.
      const cliffCapOnDraws =
        yearCeilings?.acaCliffCap === true && acaCliffDollars != null;
      let taxableDrawn = fromTaxable;
      let extraDraw = 0;
      for (const bucket of yearDrawOrder) {
        if (spendDeficit <= 0) break;
        if (bucket === "taxable") {
          const drawT = Math.min(Math.max(0, taxableBal), spendDeficit);
          basisOut(drawT, true);
          taxableBal -= drawT;
          taxableDrawn += drawT;
          fundSpendTaxable += drawT;
          spendDeficit -= drawT;
        } else if (bucket === "pretax") {
          const balanceAvail =
            Math.max(0, pretaxBalP) + Math.max(0, pretaxBalS);
          if (cliffCapOnDraws || pretaxDrawCapArg != null) {
            let drawCap = Infinity;
            // The target is stated non-null here — not via the
            // cliffCapOnDraws boolean — so the checker sees the
            // proof without a cast. The conjunct is implied by
            // cliffCapOnDraws (which requires acaCliffDollars,
            // and the target is non-null exactly when the cliff
            // is), so the branch taken never changes.
            if (cliffCapOnDraws && acaTargetDollars != null) {
              // Room left by the non-draw income (priced with
              // no conversion and no draw — precedence step 1)
              // and the gains realized so far this settlement.
              // With basis tiers the gains so far are the tier
              // sales' own accumulation (the tier ratios differ
              // per dollar, so no single rate prices them);
              // single-pool, the year's starting rate.
              const gainsSoFar =
                (sTiers
                  ? r2(pricedGains)
                  : r2(taxableDrawn * drawGainRate)) + fbGainsIn;
              const baseAcaMagi = priceWith(gainsSoFar, fbPretaxIn + fbRothIn + fbHsaIn, 0).acaMagi;
              drawCap = Math.max(0, acaTargetDollars - baseAcaMagi);
            }
            if (pretaxDrawCapArg != null) {
              drawCap = Math.min(drawCap, pretaxDrawCapArg);
            }
            extraDraw = Math.min(balanceAvail, spendDeficit, drawCap);
          } else {
            extraDraw = Math.min(balanceAvail, spendDeficit);
          }
          const fromP = Math.min(extraDraw, Math.max(0, pretaxBalP));
          const fromS = extraDraw - fromP;
          pretaxBalP -= fromP;
          pretaxBalS -= fromS;
          spendDeficit -= extraDraw;
          // RULE-OF-55 §72(t) PENALTY (Engine Review C9, Build 1):
          // a pre-tax SPENDING draw before 59½ is an early
          // distribution on its ineligible share — 10% of the
          // share that the owner's eligible balance does not
          // shelter, tested on EACH drawing owner's OWN
          // whole-year age (the spouse's share on spouseAge,
          // never the primary's age for both). The penalty adds
          // to the SAME penalty variable the conversion-
          // withholding penalty uses, so the year row, the
          // lifetime penalty, the plan score, and the funding
          // row's federal tax all carry it with no new total —
          // and it is PAID after the reprice below (from
          // Taxable, then down the debit chain), so the funding
          // identity stays exact. When an owner's eligibility
          // is UNANSWERED (no eligible balance entered), the
          // draw prices $0 penalty — the bit-identical landing
          // default — and sets the unknown flag instead of
          // silently presenting a $0. The conversion-
          // withholding penalty above DOES consult eligibility
          // (C9 Build 1 fix 1 — MUST 2: it shelters up to the
          // conversion's eligible share) and is unchanged by
          // this branch.
          // The ledger moves on every draw (eligible-first),
          // whatever the penalty answer: the dollars left the
          // pool either way. The penalty is measured FIRST,
          // against the pre-debit ledger — the shelter is the
          // eligible balance the draw ARRIVES with, not what
          // is left after it.
          // The draw share measured here is net of any pre-draw
          // tax-channel debit: the opening-tax overflow debit
          // runs before this loop, so when Taxable cannot cover
          // the opening bill it shrinks the primary-first draw
          // share — and therefore the penalty — before the loop
          // prices it (measured $9,579.46 vs $10,000 when
          // Taxable is $0).
          if (fromP > 0 && age < 59.5) {
            if (eligBalP == null) {
              spendEligUnknown = true;
            } else {
              const ineligibleP = Math.max(0, fromP - shelterP(age));
              if (ineligibleP > 0) {
                const p = r2(ineligibleP * 0.1);
                spendPenalty = r2(spendPenalty + p);
                penalty = r2(penalty + p);
              }
            }
          }
          if (fromS > 0 && spouseAge != null && spouseAge < 59.5) {
            if (eligBalS == null) {
              spendEligUnknown = true;
            } else {
              const ineligibleS = Math.max(0, fromS - shelterS(spouseAge));
              if (ineligibleS > 0) {
                const p = r2(ineligibleS * 0.1);
                spendPenalty = r2(spendPenalty + p);
                penalty = r2(penalty + p);
              }
            }
          }
          debitEligP(fromP);
          debitEligS(fromS);
        } else {
          // ROTH ORDERING (Engine Review C9, Build 2 — W3):
          // the Roth spending draw is a distribution, so it
          // goes through the ordering function on this
          // settlement's ledger copies (contributions →
          // conversion lots FIFO → earnings, primary first,
          // each owner on their own age — the survivor's age
          // once combined). The earnings portion is ordinary
          // income for the year (rothSpendEarnings, priced
          // directly in the reprice below — the draw's own
          // income, like extraDraw — so ACA / MAGI / IRMAA
          // all see it); the penalty prices on the taxable
          // portion of conversion lots inside their 5-year
          // period and on non-qualified earnings, both under
          // 59½, and joins spendPenalty — paid after the
          // reprice below, exactly like the pre-tax draw's
          // penalty beside it. A draw priced while the
          // composition was unentered prices $0 and sets the
          // unknown flag (the bit-identical landing default).
          const out = debitRothLedgers(sRothLedP, sRothLedS, spendDeficit, {
            year,
            agePrimary: rothAgeP ?? age,
            ageSpouse: rothAgeS,
          });
          const drawR = out.drawn;
          rothBal = Math.max(0, rothBal - drawR);
          fundSpendRoth += drawR;
          spendDeficit -= drawR;
          rothSpendEarnings = r2(rothSpendEarnings + out.income);
          if (out.penalty > 0) {
            spendPenalty = r2(spendPenalty + out.penalty);
            penalty = r2(penalty + out.penalty);
          }
          if (out.unknown) spendRothUnknown = true;
        }
      }
      // Priced gains: single-pool, the year's drawn total at
      // the starting gain rate; with tiers, the priced tier
      // sales' accumulated gains (each dollar at its own
      // tier's ratio — the lot-aware figure this build adds).
      const realizedGains = sTiers
        ? r2(pricedGains)
        : r2(taxableDrawn * drawGainRate);
      // The reprice prices the round's FULL income: the priced
      // channels' gains and spending draw, the Roth spending
      // draws' earnings income (this round's own draws —
      // priced directly, like extraDraw), plus the assumed
      // feedback (pre-tax and Roth tax-debit legs) the round
      // opened with. (In round 1 the feedback is $0 and this
      // is the pre-fix reprice.)
      // FOLLOW-UP #3: the gate fires on a NONZERO gains total,
      // not only a positive one — a loss-only taxable
      // withdrawal (an underwater pool's sales realize a
      // negative total) changes the year's tax too, through
      // the §1211(b) allowance ledgerFields now returns, and
      // skipping the reprice on a negative total left the
      // round priced at its pre-draw figures (AGI and tax
      // overstated by the unclaimed allowance). A $0 total
      // still skips: the opening pricing already IS the
      // round's pricing at $0 of draw income.
      const pricedGainsTotal = realizedGains + fbGainsIn;
      const pricedExtraTotal =
        extraDraw + fbPretaxIn + rothSpendEarnings + fbRothIn + fbHsaIn;
      if (pricedGainsTotal !== 0 || pricedExtraTotal > 0) {
        const repriced = priceWith(pricedGainsTotal, pricedExtraTotal, conv);
        const delta = r2(
          repriced.federalTax + repriced.stateTax - (federalTax + stateTax),
        );
        priced = repriced;
        federalTax = repriced.federalTax;
        stateTax = repriced.stateTax;
        if (delta > 0) {
          // CONVERSION-WITHHOLDING TOP-UP (Engine Review C9,
          // Build 1 — W1-B2): the opening withholding above was
          // computed on the round's OPENING tax, priced before
          // the spending draw's income was repriced in — so a
          // pretax-first plan whose draw fills the bracket
          // withheld $0 on a real bill (opening ordinary income
          // under the standard deduction) and the conversion's
          // penalty vanished with it. FIX, chosen here over
          // re-running the whole tax channel on the final bill:
          // carry the conversion's share of the reprice-delta
          // tax into the withholding — the delta tax the
          // conversion channel should have borne, grossed up
          // for its penalty exactly like the opening
          // withholding, capped at the conversion headroom
          // left after the opening withholding. Rationale: the
          // delta tax itself was already fully paid (from
          // Taxable below); what the opening-tax shortcut
          // under-charged is the §72(t) penalty on the early
          // distribution the conversion channel represents, so
          // only the top-up's tax + penalty move — out of the
          // conversion (Roth receives that much less) and off
          // the Taxable delta payment, dollar for dollar — and
          // no priced tax is created or destroyed. The top-up
          // runs ONLY when payTaxFrom is "conversion" (the
          // conversion IS the tax channel there) AND the
          // conversion owner is pre-59½ (it exists to fix the
          // penalty, not to re-route tax payments generally —
          // post-59½ the delta stays on Taxable by design, and
          // the gate's post-59½ conversion years are untouched
          // by it). With payTaxFrom "taxable" the delta stays
          // on Taxable by design too (the reprice-delta payment
          // below never was a pre-tax distribution). The top-up
          // creates no income (the withholding is part of the
          // conversion, already priced) and no gains (the
          // Taxable payment it displaces never happens), so the
          // settlement iteration converges on it like any other
          // round-local figure.
          let topUpTax = 0;
          let topUpTotal = 0;
          if (
            inputs.payTaxFrom === "conversion" &&
            convOwnerAge < 59.5 &&
            additionalArg > 0
          ) {
            const headroom = Math.max(
              0,
              additionalArg - withheldFromConversion,
            );
            if (headroom > 0) {
              // MUST 2 (same treatment as the opening
              // withholding): the top-up distribution shelters
              // in the eligible share the opening withholding
              // left (convEligShelterRemaining), so its
              // penalty is 10% of the ineligible remainder
              // only — grossed up on that remainder. The most
              // tax the headroom can carry grows with the
              // shelter: total = tax + (tax − shelter)/9 ≤
              // headroom, i.e. tax ≤ (9 × headroom + shelter)/10
              // (with no shelter this is the pre-fix 90% of
              // headroom, bit-identical).
              const wantTax = Math.min(
                delta,
                r2((9 * headroom + convEligShelterRemaining) / 10),
              );
              // MUST 1: the top-up is a distribution out of
              // the conversion — it can only distribute Roth
              // dollars that are actually there at the reprice
              // point. The spending draw above may already have
              // spent the conversion's Roth inflow, so the
              // distribution is capped at the lesser of the
              // conversion headroom and rothBal; the remainder
              // of the delta tax stays on the Taxable /
              // debitUnpaid path below and lands in unpaidTax
              // honestly, instead of being recorded as tax paid
              // from nothing.
              const topUpCapacity = Math.min(
                headroom,
                Math.max(0, rothBal),
              );
              const g = grossUpWithheld(
                wantTax,
                convEligShelterRemaining,
                topUpCapacity,
              );
              const topUpPenalty = g.penalty;
              if (g.tax > 0) {
                topUpTax = r2(g.tax);
                topUpTotal = r2(topUpTax + topUpPenalty);
                penalty = r2(penalty + topUpPenalty);
                withheldFromConversion = r2(
                  withheldFromConversion + topUpTotal,
                );
                // The top-up leaves the conversion (Roth
                // receives that much less) and joins the
                // pre-tax tax funding — the funding row's
                // pre-tax leg for this bill. The cap above
                // already bounds the top-up by rothBal, so
                // the max(0, …) here only absorbs sub-cent
                // rounding dust, never a real shortfall.
                rothBal = Math.max(0, rothBal - topUpTotal);
                fundTaxPretax = r2(fundTaxPretax + topUpTotal);
                // ROTH ORDERING (Engine Review C9, Build 2 —
                // W3): the top-up is a withholding OUT OF
                // this conversion, so it shrinks the lots
                // this round appended — primary first (the
                // conversion sourced primary-first), never
                // an older lot. The spending draw above may
                // already have spent part of the new lot, so
                // a remainder the lots cannot cover comes
                // out of the IRA ledger's residual — and the
                // residual consumes COMPOSITION, not just
                // the balance (C9 Build 2 fix 3 — Pass 4
                // SHOULD-1): contributions first, then
                // conversion lots FIFO, then earnings, via
                // shrinkRothAccountLedgerBalance, mirroring
                // debitRothAccountLedger's order. Before
                // Fix 3 the residual touched `.balance`
                // only, so a top-up the lots could not cover
                // zeroed an IRA ledger while its
                // contributions stood — a $0 balance with
                // standing contributions, the phantom the
                // merge guard's premise relied on never
                // existing. The residual IS reachable: the
                // top-up cap is on TOTAL Roth balance while
                // the lot step covers only IRA lots, so a
                // remainder reaches the IRA ledgers whenever
                // the spending draw has already consumed
                // most of the new lot. The residual never
                // touches the employer legs, so a remainder
                // the IRA ledgers cannot cover stays in the
                // employer legs (the year-end Roth is read
                // off the ledgers, so those dollars stay in
                // Roth) — the scalar/ledger gap is
                // pre-existing and unchanged by this fix:
                // the balance reduction here is identical
                // to before, only the composition it
                // consumes is now honest.
                let shrinkLeft = topUpTotal;
                for (const [led, lot] of [
                  [sRothLedP, appendedLotP],
                  [sRothLedS, appendedLotS],
                ] as const) {
                  if (shrinkLeft <= 0) break;
                  if (lot != null) {
                    const s = Math.min(shrinkLeft, lot.taxable);
                    lot.taxable = r2(lot.taxable - s);
                    led.ira.balance = Math.max(0, led.ira.balance - s);
                    shrinkLeft = r2(shrinkLeft - s);
                  }
                }
                if (shrinkLeft > 0) {
                  shrinkLeft = r2(
                    shrinkRothAccountLedgerBalance(
                      sRothLedP.ira,
                      shrinkLeft,
                    ),
                  );
                  if (shrinkLeft > 0) {
                    shrinkLeft = r2(
                      shrinkRothAccountLedgerBalance(
                        sRothLedS.ira,
                        shrinkLeft,
                      ),
                    );
                  }
                }
                // The backstop (C9 Build 2 fix 5 — Pass 6
                // SHOULD-1): the lot step above zeroes a
                // balance while shrinking only the appended
                // lot, consuming NO composition — so when it
                // zeroes the balance, the old lots (and any
                // contributions above the balance) stand on a
                // $0 KNOWN ledger, and the residual shrink
                // never runs (shrinkLeft = 0) or enters at $0
                // and early-returns. ONE call site here, after
                // the lot-step loop / residual block, covers
                // BOTH sub-cases, on both IRA legs. Fixing
                // shrink's early return alone does NOT fix the
                // demonstrated case — the residual never runs
                // there. A no-op whenever the balance is
                // positive or composition is already clear, so
                // the gate stays byte-identical.
                clearEmptyRothAccountLedger(sRothLedP.ira);
                clearEmptyRothAccountLedger(sRothLedS.ira);
              }
            }
          }
          const pay = Math.min(
            delta - topUpTax,
            Math.max(0, taxableBal),
          );
          // The delta payment's own sale gains are created
          // feedback, priced by the next round.
          createdFbGains += basisOut(pay);
          taxableBal -= pay;
          fundTaxTaxable += pay;
          taxableTaxLegs += pay;
          const rest = delta - topUpTax - pay;
          if (rest > 0) unpaidTaxAmt += debitUnpaid(rest);
        } else if (delta < 0) {
          // A settlement credit back into Taxable is after-tax
          // money in: the drift ledger's basis rises with it.
          taxableBal += -delta;
          basisIn(-delta);
          fundTaxTaxable += delta;
        }
      }
      // SPENDING-DRAW PENALTY PAYMENT (Engine Review C9, Build 1
      // — W2-D3, the "fund it" leg): the §72(t) penalty the draw
      // loop priced is an additional tax liability, and the
      // settlement pays it exactly like the reprice delta above
      // — from Taxable first, the remainder down the debit
      // chain — so the funding row's federal tax (federal +
      // penalty) is fully funded and the funding identity stays
      // exact. The payment's own Taxable-sale gains are created
      // feedback, priced by the next round, exactly like the
      // delta payment's; the debit chain's pre-tax legs create
      // pre-tax feedback the same way and carry NO penalty of
      // their own (the coordinator's scope decision — see the
      // debitUnpaid note). The withholding penalty needs no
      // payment here: it was already funded inside the
      // conversion (the gross-up), and the B2 top-up above was
      // funded out of the conversion too.
      if (spendPenalty > 0) {
        const payPen = Math.min(spendPenalty, Math.max(0, taxableBal));
        createdFbGains += basisOut(payPen);
        taxableBal -= payPen;
        fundTaxTaxable += payPen;
        taxableTaxLegs += payPen;
        const restPen = r2(spendPenalty - payPen);
        if (restPen > 0) unpaidTaxAmt += debitUnpaid(restPen);
      }
      // Leftover surplus cash (income beyond spending + taxes) is
      // saved into Taxable — after-tax money, so on the drift
      // ledger the basis dollars rise by the same amount.
      const surplusLeft = surplusCash - taxFromCash;
      if (surplusLeft > 0) {
        taxableBal += surplusLeft;
        basisIn(surplusLeft);
      }
      // TAXABLE YIELDS, reinvested: the year's yield cash is
      // treated as reinvested distributions — it is already
      // inside the balance (the balance grows at the full
      // expected return, of which the yield is a component), so
      // no balance moves here; the basis ledger rises by the
      // FULL yield amount, dollar for dollar, with NO balance
      // cap — the single pool's basisIn adds it outright, and
      // the tiers path adds the same total (reinvestYield-
      // IntoTiers, lowest basis ratio first, uncapped). The basis is
      // dollars paid for the reinvested shares: when the
      // yields outrun the year's total return, or a tier
      // stands at its basis, the true basis passes the
      // balance rather than being discarded — capping it
      // here invented gains on later draws (FOLLOW-UP #2).
      // The tiers path must NOT route this through basisIn /
      // buyIntoTiers either: that helper is for real after-tax
      // inflows (the surplus sweep above, settlement credits),
      // whose balance genuinely rises with the money — the
      // yield arrives with no balance of its own, so routing
      // it there minted a phantom inflow-tier balance every
      // year, and the committed tier ledger drifted above the
      // settled balance by roughly each year's yield,
      // compounding. On the legacy (blank-basis) path basisIn
      // is a no-op and the commit's own update adds the yield
      // there.
      if (yieldTotal > 0) {
        if (sTiers) {
          reinvestYieldIntoTiers(sTiers, yieldTotal);
        } else {
          basisIn(yieldTotal);
        }
      }

      // ACA premium reconciliation (build v135): the
      // credit THIS round's final pricing creates — priced
      // from the round's final ACA MAGI through the same
      // §36B step the year assembly reports (projected mode,
      // this year's benchmark and household). The year-level
      // driver compares it against the round's assumed credit
      // (fbCreditIn) and re-settles until they agree. $0 in a
      // year the reconciliation does not engage.
      const createdFbCredit =
        (premiumReconcile || healthAcaThisYear) && benchmark != null
          ? acaCreditFor({
              magi: priced.acaMagi,
              householdSize,
              coverageYear: year,
              benchmarkAnnual: benchmark,
              projected: true,
            }).credit
          : 0;
      // HSA ADDITIONAL TAX (Engine Review C9, Build 4 —
      // W2-D1): the §223(f)(4) 20% additional tax the HSA
      // leg's distributions carried joins `penalty` here —
      // the same variable the §72(t) penalties use — so the
      // year row, the lifetime penalty, the plan score, and
      // the funding row's federal tax all carry it with no
      // new total. It is scored, NOT paid, here: the leg's
      // gross-up already funded it out of the distribution
      // itself (see debitUnpaid), and the spendPenalty
      // payment above pays only spendPenalty — adding it
      // there would pay it twice.
      penalty = r2(penalty + hsaAddlTax);
      return {
        priced,
        federalTax,
        stateTax,
        penalty,
        // ACA premium reconciliation (build v135): the
        // credit this round's spending need assumed and the
        // credit its final pricing created (see above).
        feedbackCredit: fbCreditIn,
        createdFbCredit: r2(createdFbCredit),
        // Total priced gains: the priced channels' gains plus
        // the feedback gains this round's pricing included —
        // every gain the year's priced figures recognize.
        realizedGains: r2(realizedGains + fbGainsIn),
        // SETTLEMENT ITERATION surfacing: the feedback this
        // round's pricing assumed (fbGainsIn / fbPretaxIn /
        // fbRothIn / fbHsaIn — at the fixed point, the income
        // the tax channels actually created) and the feedback
        // this round's debits created. The year assembly adds
        // feedbackPretax wherever it re-prices the settled
        // year; settleYear drives the iteration off the
        // created legs.
        feedbackGains: fbGainsIn,
        feedbackPretax: fbPretaxIn,
        // ROTH EARNINGS FEEDBACK (Engine Review C9, Build 2
        // — W3): the Roth tax-debit-leg feedback this round's
        // pricing assumed and the feedback its debits
        // created — the third leg of the settlement fixed
        // point, iterated exactly like gains / pre-tax.
        feedbackRoth: fbRothIn,
        createdFbRoth: r2(createdFbRoth),
        // HSA FEEDBACK (Engine Review C9, Build 4 — W2-D1):
        // the HSA tax-debit-leg feedback this round's
        // pricing assumed and the feedback its debits created
        // — the fourth leg of the settlement fixed point,
        // iterated exactly like gains / pre-tax / Roth.
        feedbackHsa: fbHsaIn,
        createdFbHsa: r2(createdFbHsa),
        // ROTH EARNINGS INCOME (Engine Review C9, Build 2 —
        // W3): the year's Roth earnings income this
        // settlement priced — the spending draws' earnings
        // plus the assumed tax-debit-leg feedback — the
        // figure the year assembly carries into the row's
        // rothEarningsIncome and the detail's income pieces.
        rothEarningsIncome: r2(rothSpendEarnings + fbRothIn),
        // ROTH BASIS UNKNOWN (Engine Review C9, Build 2 —
        // W3): whether this settlement priced a Roth draw on
        // unentered composition (spending or tax-debit leg).
        rothBasisUnknown: spendRothUnknown,
        createdFbGains: r2(createdFbGains),
        createdFbPretax: r2(createdFbPretax),
        // Total drawn from Taxable this settlement (tax paid
        // from Taxable + spending draws) — the gain-realizing
        // draws the harvest's basis ledger reduces pro-rata.
        taxableDrawn,
        // (Engine Review C3, NICE-1): the tax legs' Taxable
        // sales beyond the priced draws above (reprice-delta
        // pay, penalty pay, unpaid-tax debit's Taxable leg) —
        // the sales the legacy display's flat-% basis update
        // must also remove basis for. Display-only.
        taxableTaxLegs,
        // The drift ledger's basis dollars at settlement end
        // (pre-growth, pre-harvest); read only on drift runs —
        // the legacy path keeps its own ledger update below.
        // With basis tiers this is the tier ledger's total and
        // tierEnd carries the per-tier split the year commits.
        taxableBasisEnd: sTiers
          ? sTiers.reduce((s, t) => s + t.basis, 0)
          : basisBal,
        tierEnd: sTiers,
        extraDraw,
        pretaxBalP,
        pretaxBalS,
        // RULE-OF-55 (C9 Build 1): the kept settlement's
        // eligible remainders — committed by the year below,
        // exactly like the balances beside them — and whether
        // this settlement priced a pre-59½ pre-tax draw on
        // unanswered eligibility.
        eligBalP,
        eligBalS,
        earlyWithdrawalEligibilityUnknown: spendEligUnknown,
        // ROTH LEDGERS (Engine Review C9, Build 2 — W3): the
        // kept settlement's ledger copies — committed by the
        // year below, exactly like the balances and the
        // eligible remainders beside them.
        rothLedP: sRothLedP,
        rothLedS: sRothLedS,
        // APPENDED CONVERSION LOT (fix round 3 — MUST-C3-1/
        // C3-2): the amount actually appended to each
        // owner's IRA ledger this round (see the note at the
        // append above) — the advance's lot amount and IRA
        // debit cap, net of the opening withholding and
        // excluding the already-converted amount.
        appendedLotAmtP,
        appendedLotAmtS,
        // EARLIEST LOT YEAR (Engine Review C9, Build 2 —
        // W3): the earliest conversion-lot year this
        // settlement's ledgers held before any debit — the
        // figure the year's fiveYearClockYear derives from.
        earliestRothLotYear,
        rothBal,
        taxableBal,
        // HSA (Engine Review C9, Build 4 — W2-D1): the kept
        // settlement's HSA balance after the leg's debits —
        // committed by the year below, exactly like the
        // balances beside it, then grown at the year's rate.
        hsaBal,
        // YEAR FUNDING capture (see the trackers above): this
        // settlement's gross funding flows, before the yield
        // attribution the year assembly applies. taxFromCash is
        // the part of the tax bill the year's surplus cash
        // income paid; the fund* amounts are the account flows
        // applied to spending and to the tax bill.
        spendNeed,
        // SPEND SHORTFALL (FIX 3): the residual spending
        // deficit after this settlement's draw-order loop —
        // the part of the year's spending need the settlement
        // could not fund. $0 whenever the year funds in full.
        spendDeficit: r2(spendDeficit),
        // UNPAID TAX (round-5 fix 1): this settlement's debit
        // chains' unpayable remainder — priced tax no balance
        // could cover. $0 whenever the year's tax was fully
        // paid out of the accounts.
        unpaidTax: r2(unpaidTaxAmt),
        taxFromCash,
        fundTaxTaxable,
        fundTaxPretax,
        fundTaxRoth,
        fundTaxHsa,
        fundSpendTaxable,
        fundSpendRoth,
        // Spend-from-cash (see the step above): this
        // settlement's cash-paid spending share and its sleeve
        // balance at settlement end — committed by the year
        // only from the KEPT settlement.
        cashSpend: cashSpendAmt,
        sleeveEnd: sleeveBal,
      };
    };

    // SETTLEMENT ITERATION driver: re-run the round with the
    // previous round's created feedback as the assumed
    // feedback until the two agree to the cent on ALL FOUR
    // components (the fixed point). Bounded: at most
    // SETTLEMENT_MAX_ROUNDS rounds, and a repeated assumed
    // set (a cycle — bracket-boundary jumps can in principle
    // alternate two states) stops the iteration at once. If
    // no round is an exact fixed point, the round whose
    // created feedback came CLOSEST to its assumed feedback
    // (smallest total cent mismatch) is returned — the best
    // iterated state, never a loop. Every re-settlement the
    // year performs (the ceiling convergence loop, the cliff
    // draw-cap binary search, the spend-from-cash growth
    // search) calls settleYear, so each candidate it keeps is
    // itself a fully iterated settlement and the cliff /
    // ceiling properties are checked against iterated priced
    // figures.
    // CONVERGENCE SURFACING (LOW-1): the returned settlement
    // also carries whether the kept round was an exact fixed
    // point and, when it was not, the kept round's residual
    // mismatch per component in integer cents — so a year
    // priced from a best-effort state is distinguishable from
    // an exactly settled one everywhere the settlement flows.
    // Observability only: the kept round is chosen exactly as
    // before, so no priced figure moves.
    const SETTLEMENT_MAX_ROUNDS = 100;
    const settleYearOnce = (
      additionalArg: number,
      pretaxDrawCapArg: number | undefined,
      // ACA premium reconciliation (build v135): the
      // premium credit this settlement assumes throughout (see
      // settleRound's fbCreditIn). Constant across the rounds
      // below — the year-level settleYear driver iterates it.
      fbCreditIn: number,
    ) => {
      let fbGains = 0;
      let fbPretax = 0;
      // ROTH EARNINGS FEEDBACK (Engine Review C9, Build 2 —
      // W3): the third leg of the fixed point — the Roth
      // tax-debit legs' earnings income — iterated exactly
      // like gains / pre-tax.
      let fbRoth = 0;
      // HSA FEEDBACK (Engine Review C9, Build 4 — W2-D1):
      // the fourth leg of the fixed point — the HSA
      // tax-debit leg's distribution income — iterated
      // exactly like gains / pre-tax / Roth.
      let fbHsa = 0;
      let best: ReturnType<typeof settleRound> | null = null;
      let bestMismatch = Infinity;
      let bestConverged = false;
      let bestMismatchGainsCents = 0;
      let bestMismatchPretaxCents = 0;
      let bestMismatchRothCents = 0;
      let bestMismatchHsaCents = 0;
      // (Engine Review C3, C3-S1 diagnostics): how many rounds
      // the kept settlement took and why the iteration stopped.
      let roundsUsed = 0;
      let innerStop: "converged" | "repeated-assumption" | "iteration-limit" =
        "iteration-limit";
      const seenAssumed = new Set<string>();
      for (let round = 0; round < SETTLEMENT_MAX_ROUNDS; round++) {
        const key = `${r2(fbGains)}|${r2(fbPretax)}|${r2(fbRoth)}|${r2(fbHsa)}`;
        if (seenAssumed.has(key)) {
          // A repeated assumed set — the iteration cycles.
          innerStop = "repeated-assumption";
          break;
        }
        seenAssumed.add(key);
        roundsUsed = round + 1;
        const s = settleRound(
          additionalArg,
          pretaxDrawCapArg,
          fbGains,
          fbPretax,
          fbRoth,
          fbHsa,
          fbCreditIn,
        );
        const mismatchGains = Math.abs(s.createdFbGains - fbGains);
        const mismatchPretax = Math.abs(s.createdFbPretax - fbPretax);
        const mismatchRoth = Math.abs(s.createdFbRoth - fbRoth);
        const mismatchHsa = Math.abs(s.createdFbHsa - fbHsa);
        const mismatch = mismatchGains + mismatchPretax + mismatchRoth + mismatchHsa;
        if (s.createdFbGains === r2(fbGains) && s.createdFbPretax === r2(fbPretax) && s.createdFbRoth === r2(fbRoth) && s.createdFbHsa === r2(fbHsa)) {
          // Exact fixed point: the assumed feedback IS
          // the feedback this round's debits created.
          best = s;
          bestConverged = true;
          bestMismatchGainsCents = 0;
          bestMismatchPretaxCents = 0;
          bestMismatchRothCents = 0;
          bestMismatchHsaCents = 0;
          innerStop = "converged";
          break;
        }
        if (mismatch < bestMismatch) {
          bestMismatch = mismatch;
          best = s;
          bestMismatchGainsCents = Math.round(mismatchGains * 100);
          bestMismatchPretaxCents = Math.round(mismatchPretax * 100);
          bestMismatchRothCents = Math.round(mismatchRoth * 100);
          bestMismatchHsaCents = Math.round(mismatchHsa * 100);
        }
        fbGains = s.createdFbGains;
        fbPretax = s.createdFbPretax;
        fbRoth = s.createdFbRoth;
        fbHsa = s.createdFbHsa;
      }
      // The loop always runs at least one round, so `best` is
      // always set; the fallback only satisfies the type.
      const kept =
        best ?? settleRound(additionalArg, pretaxDrawCapArg, 0, 0, 0, 0, fbCreditIn);
      const fallbackRounds = best != null ? roundsUsed : 1;
      const fallbackStop =
        best != null
          ? innerStop
          : kept.createdFbGains === 0 && kept.createdFbPretax === 0 && kept.createdFbRoth === 0 && kept.createdFbHsa === 0
            ? "converged"
            : "iteration-limit";
      return {
        ...kept,
        settlementConverged:
          best != null
            ? bestConverged
            : kept.createdFbGains === 0 && kept.createdFbPretax === 0 && kept.createdFbRoth === 0 && kept.createdFbHsa === 0,
        settlementMismatchCents:
          best != null
            ? { gains: bestMismatchGainsCents, pretax: bestMismatchPretaxCents, roth: bestMismatchRothCents, hsa: bestMismatchHsaCents, acaCredit: 0 }
            : {
                gains: Math.round(Math.abs(kept.createdFbGains) * 100),
                pretax: Math.round(Math.abs(kept.createdFbPretax) * 100),
                roth: Math.round(Math.abs(kept.createdFbRoth) * 100),
                hsa: Math.round(Math.abs(kept.createdFbHsa) * 100),
                acaCredit: 0,
              },
        // (Engine Review C3, C3-S1): the inner iteration's own
        // diagnostics. The ACA component is 0 here by
        // construction — this driver iterates gains / pre-tax
        // / Roth / HSA only, at a FIXED assumed credit; the outer driver
        // (settleYear) overwrites acaCredit with the kept
        // pass's own credit residual.
        settlementRounds: fallbackRounds,
        settlementInnerStopReason: fallbackStop,
      };
    };

    // ACA PREMIUM RECONCILIATION driver (build v135): the
    // settlement every caller below uses. With the
    // reconciliation off this is settleYearOnce exactly (the
    // assumed credit is never read). With it on, the driver's
    // assumed credit starts at premiumInitialCredit — the
    // credit that leaves the year's net premium at the
    // embedded amount, so the first settlement funds the base
    // need verbatim — and re-settles with each settlement's
    // own created credit as the next assumption until the
    // assumed credit IS the priced credit (the fixed point
    // where the funded spending, the draws, the MAGI, and the
    // credit all describe the same year). Bounded at 8
    // settlements and cycle-safe (a repeated assumption stops
    // the iteration — the credit is a step function at the
    // cliff, so two states can in principle alternate); when
    // no settlement is an exact credit fixed point, the one
    // whose created credit came closest to its assumed credit
    // is kept (ties keep the earlier, less-adjusted
    // settlement) and the year reports settlementConverged
    // false, exactly as a non-converged debit-feedback
    // settlement does. Every re-settlement the year performs
    // (the ceiling convergence, the bisections) calls this
    // driver, so each candidate it keeps is premium-consistent
    // in the same way.
    const settleYear = (additionalArg: number, pretaxDrawCapArg?: number) => {
      if (!premiumReconcile && !healthAcaThisYear) {
        // No ACA driver ran: the outer level never executed,
        // so the outer stop reason IS the inner one and the
        // pass count is 1 (the single settleYearOnce call).
        const s = settleYearOnce(additionalArg, pretaxDrawCapArg, 0);
        return {
          ...s,
          settlementPasses: 1,
          settlementStopReason: s.settlementInnerStopReason,
        };
      }
      // The health premium term (build v208) iterates the
      // same credit fixed point, starting from a $0 assumed
      // credit (its first settlement funds the full gross
      // premium; the iteration then moves the funded net
      // premium to the credit the settlement prices).
      //
      // CREDIT FIXED-POINT ITERATION (Engine Review C9,
      // Build 5 — W5-B1): one bounded run of the assumed /
      // created credit iteration from a seed. Returns the
      // exactly-converged settlement when a pass's created
      // credit equals its assumed credit, else the closest
      // settlement seen (smallest |created − assumed|) with
      // the stop reason. The caller below decides which
      // run's settlement the year keeps.
      type CreditIteration =
        | {
            converged: true;
            settlement: ReturnType<typeof settleYearOnce>;
            passes: number;
          }
        | {
            converged: false;
            settlement: ReturnType<typeof settleYearOnce> | null;
            passes: number;
            stopReason:
              | "repeated-assumption"
              | "iteration-limit";
          };
      const iterateCreditFrom = (seed: number): CreditIteration => {
        let assumed = seed;
        let best: ReturnType<typeof settleYearOnce> | null = null;
        let bestCreditDiff = Infinity;
        let passesUsed = 0;
        let outerStop: "repeated-assumption" | "iteration-limit" =
          "iteration-limit";
        const seenCredits = new Set<number>();
        for (let pass = 0; pass < 8; pass++) {
          if (seenCredits.has(assumed)) {
            // A repeated assumed credit — the iteration cycles.
            outerStop = "repeated-assumption";
            break;
          }
          seenCredits.add(assumed);
          passesUsed = pass + 1;
          const s = settleYearOnce(additionalArg, pretaxDrawCapArg, assumed);
          const diff = Math.abs(s.createdFbCredit - assumed);
          if (s.createdFbCredit === r2(assumed)) {
            // Exact credit fixed point: the settlement funded
            // the premium its own pricing implies.
            return { converged: true, settlement: s, passes: passesUsed };
          }
          if (diff < bestCreditDiff) {
            bestCreditDiff = diff;
            best = s;
          }
          assumed = s.createdFbCredit;
        }
        return {
          converged: false,
          settlement: best,
          passes: passesUsed,
          stopReason: outerStop,
        };
      };
      const first = iterateCreditFrom(
        premiumReconcile ? premiumInitialCredit : 0,
      );
      // (Engine Review core, S-3): the credit priced at the cliff
      // itself, shared by both re-seed attempts below — the
      // converged-$0 branch and the non-converged branch. Hoisted
      // verbatim from the converged branch's inline computation;
      // the expression and its inputs are unchanged, and
      // acaCreditFor is pure, so computing it here moves nothing.
      const cliffCredit =
        benchmark != null && acaCliffDollars != null
          ? acaCreditFor({
              magi: acaCliffDollars,
              householdSize,
              coverageYear: year,
              benchmarkAnnual: benchmark,
              projected: true,
            }).credit
          : 0;
      if (first.converged) {
        // W5-B1 DEGENERATE-$0 RE-SEED: the credit map has
        // TWO exact fixed points whenever funding the full
        // gross premium pushes MAGI over the cliff while
        // funding the net premium keeps it under: the $0
        // state (assume $0 → fund the gross premium →
        // MAGI over the cliff → credit $0, self-consistent)
        // and the credit-keeping state (assume the intact
        // credit → fund the net premium → MAGI under the
        // cliff → the same credit, self-consistent). The
        // iteration from $0 finds the $0 state on its first
        // pass — created $0 equals assumed $0 — and returns
        // it at once, never discovering the credit-keeping
        // state at the same conversion. The cliff-cap
        // grow-back then bisects on the $0 state's MAGI,
        // which jumps over the target a cent past the
        // crossing (measured on the sample household's
        // 2030 tax-first year: feasible to $4,659.33 /
        // MAGI $120,709.15, $132,000.01 at $4,659.34), so
        // the year strands ~$6,291 of conversion room.
        // When the first run converges to the $0 state,
        // re-run the iteration once from the credit priced
        // at the cliff itself — the largest credit the year
        // can price while on the cliff, hence a seed whose
        // first settlement funds a smaller need than the
        // $0 state and lands under the cliff whenever a
        // credit-keeping state exists — and keep the
        // re-seeded settlement ONLY if it converges exactly
        // to a credit above $0. In a genuinely over-cliff
        // year no such state exists: the re-seed converges
        // back to $0 (or not at all) and the year keeps
        // the $0 settlement exactly as before. The re-seed
        // never displaces an exact non-$0 fixed point and
        // never displaces an exact fixed point with an
        // unconverged one. The ACA residual is 0 by the
        // equality just checked in either branch; the inner
        // fields pass through untouched.
        if (first.settlement.createdFbCredit === 0) {
          if (cliffCredit > 0) {
            const second = iterateCreditFrom(cliffCredit);
            if (
              second.converged &&
              second.settlement.createdFbCredit > 0
            ) {
              return {
                ...second.settlement,
                settlementMismatchCents: {
                  ...second.settlement.settlementMismatchCents,
                  acaCredit: 0,
                },
                settlementPasses: second.passes,
                settlementStopReason: "converged" as const,
              };
            }
          }
        }
        return {
          ...first.settlement,
          settlementMismatchCents: {
            ...first.settlement.settlementMismatchCents,
            acaCredit: 0,
          },
          settlementPasses: first.passes,
          settlementStopReason: "converged" as const,
        };
      }
      // No exact fixed point (a cliff-edge alternation): keep
      // the closest settlement and report it unconverged. The
      // iteration always runs at least one pass, so the
      // closest settlement is set; the fallback only
      // satisfies the type.
      const kept =
        first.settlement ??
        settleYearOnce(
          additionalArg,
          pretaxDrawCapArg,
          premiumReconcile ? premiumInitialCredit : 0,
        );
      // (Engine Review C3, C3-S1): the kept pass's own ACA
      // credit residual — |created credit − assumed credit|
      // of the kept settlement, in integer cents — computed
      // from the kept object itself (its createdFbCredit
      // against its feedbackCredit, the assumption it was
      // priced under), never from the year's reported
      // post-harvest credit.
      const keptAcaCreditCents = Math.round(
        Math.abs(kept.createdFbCredit - kept.feedbackCredit) * 100,
      );
      // (Engine Review core, S-3): the first run did not converge,
      // and the kept settlement's own ACA residual is above $0 —
      // the credit iteration itself alternates, so no exact fixed
      // point was found from the first seed. Attempt the re-seed
      // once from the cliff credit, exactly as the converged-$0
      // branch does above, and keep it ONLY if it converges
      // exactly to a credit above $0. The residual > $0 gate is
      // a defensive pin: it skips the re-seed when the kept
      // settlement's credit residual is already 0¢, i.e. the year
      // is settled on its credit within tolerance. With
      // cent-quantized inputs that cannot happen on this branch —
      // a 0¢ residual would have converged — so the gate only
      // ever filters a sub-cent edge, and it can only ever skip
      // a re-seed attempt, never cause a wrong one. In a
      // genuinely over-cliff year no such state exists: the
      // re-seed converges back to $0 (or not at all), and the
      // year keeps its closest settlement exactly as before.
      if (keptAcaCreditCents > 0 && cliffCredit > 0) {
        const second = iterateCreditFrom(cliffCredit);
        if (
          second.converged &&
          second.settlement.createdFbCredit > 0
        ) {
          return {
            ...second.settlement,
            settlementMismatchCents: {
              ...second.settlement.settlementMismatchCents,
              acaCredit: 0,
            },
            settlementPasses: second.passes,
            settlementStopReason: "converged" as const,
          };
        }
      }
      return {
        ...kept,
        settlementConverged: false,
        settlementMismatchCents: {
          ...kept.settlementMismatchCents,
          acaCredit: keptAcaCreditCents,
        },
        settlementPasses: first.settlement != null ? first.passes : 1,
        settlementStopReason:
          first.settlement != null ? first.stopReason : "iteration-limit",
      };
    };

    // Whether a FINAL priced year respects every switched-on
    // ceiling — the same caps fillConversion solves against
    // (bracket top / 0% LTCG space on taxable income, IRMAA tier
    // cap / custom cap on MAGI, ACA cliff on ACA MAGI), checked
    // against the settled year's official figures.
    // (Engine Review C3, NICE-3): the candidate conversion is
    // a parameter, not the year's current `additional` / `conversion`
    // lets — callers judge settlements priced at other conversions
    // (the R7-4 bisection's at-zero and mid candidates, the
    // grow-backs' grown candidates), and the ACA-inactive-only-
    // ceiling branch below reads the conversion being judged.
    const respectsCeilings = (p: PriceYearResult, additionalToJudge: number): boolean => {
      const ceilings = yearCeilings;
      if (!ceilings) return true;
      const law = lawForYear(year);
      const fs = effFilingStatus;
      let taxableCap = Infinity;
      if (ceilings.bracketTopPct != null) {
        const idx = law.rates.indexOf(ceilings.bracketTopPct);
        if (idx >= 0) {
          taxableCap = Math.min(taxableCap, law.brackets[fs][idx] ?? Infinity);
        }
      }
      if (ceilings.ltcgZeroCap) {
        taxableCap = Math.min(taxableCap, law.ltcgZeroTop[fs]);
      }
      let magiCap = Infinity;
      if (ceilings.irmaaTierCap != null) {
        // Same deflated top-of-tier boundary as fillConversion
        // and the classifier (see irmaaTierUpTo).
        magiCap = Math.min(
          magiCap,
          irmaaTierUpTo(ceilings.irmaaTierCap, fs, law, year, inputs.inflationPct),
        );
      }
      if (ceilings.magiCap != null) magiCap = Math.min(magiCap, ceilings.magiCap);
      if (p.taxableIncome > taxableCap + 0.005) return false;
      if (p.magi > magiCap + 0.005) return false;
      if (ceilings.acaCliffCap) {
        // The target is stated non-null alongside the cliff —
        // it is non-null exactly when the cliff is — so the
        // checker sees the proof without a cast. The conjunct
        // is implied, so the branch taken never changes.
        if (acaCliffDollars != null && acaTargetDollars != null) {
          if (p.acaMagi > acaTargetDollars + 0.005) return false;
        } else if (
          ceilings.bracketTopPct == null &&
          ceilings.irmaaTierCap == null &&
          !ceilings.ltcgZeroCap &&
          ceilings.magiCap == null &&
          already + additionalToJudge > 0
        ) {
          // ACA inactive and the cliff cap is the only ceiling:
          // fillConversion converts $0 in this case, so any
          // priced conversion here (the already-converted
          // top-up) is the user's own, not the strategy's — but
          // a strategy-driven additional conversion must be $0.
          if (additionalToJudge > 0) return false;
        }
      }
      return true;
    };

    // 3–6 (iterated). Settle the year, and whenever the settled
    // year's draws created income that breaches a switched-on
    // ceiling, re-solve the conversion against the repriced base
    // (the realized gains and extra pre-tax draw the settlement
    // produced) and re-settle from the starting balances. At
    // most 6 settlements per year; the loop stops as soon as the
    // FINAL priced figures respect every ceiling, or the
    // conversion reaches $0 — in which case the year honestly
    // shows the breach the draws alone created. Uncapped and
    // already-compliant years settle exactly once, unchanged.
    let settled = settleYear(additional);
    if (yearCeilings && ceilingsActive(yearCeilings) && inWindow) {
      for (let pass = 1; pass < 6; pass++) {
        if (additional <= 0 || respectsCeilings(settled.priced, additional)) break;
        const target = fillConversion({
          base: {
            ...fillBase,
            ...ledgerFields(settled.realizedGains + injectedLtcg),
            // ROTH EARNINGS INCOME (Engine Review C9, Build 2
            // — W3): the settled year's Roth earnings income
            // rides the base's ordinary-income dial beside the
            // pre-tax draw — the re-solve prices the year as
            // settled, Roth earnings included. (The base
            // carries no §72(t) eligibility facts, so the
            // fold prices income only, never a penalty.)
            // HSA (Engine Review C9, Build 4 — W2-D1): the
            // settled year's HSA distribution income rides
            // the same dial beside them, for the same reason.
            extraPreTaxDraw:
              settled.extraDraw +
              settled.feedbackPretax +
              settled.rothEarningsIncome +
              settled.feedbackHsa,
          },
          ceilings: yearCeilings,
          maxConversion: pretaxAfterRmd + already,
          acaCliff: acaCliffDollars,
          guardrailTargetPct,
        });
        let next = Math.max(
          0,
          Math.min(target - already, pretaxAfterRmd, preserveRoom),
        );
        // The repriced base prices the breaching conversion
        // exactly as settled, so the solver's answer is always
        // smaller; if rounding ever says otherwise, step down
        // one $100 fill step to guarantee progress.
        if (next >= additional) next = Math.max(0, additional - 100);
        if (next === additional) break;
        additional = next;
        conversion = already + additional;
        settled = settleYear(additional);
      }
    }
    // Round-7 R7-4 (defect 2.2) — FINAL CEILING CLAMP: the
    // re-solve loop above stops after at most 6 settlements
    // and could ship a year still breaching a switched-on
    // ceiling with conversion above $0 (external-review
    // instance: a fill to 35% settled at taxable income
    // $796,465.20 against the 2026 MFJ 35% top of $768,700 —
    // a compliant lower fill existed). When a breach remains
    // and the conversion is above $0, bisect the conversion
    // against the FINAL priced figures — a settlement's
    // priced figures are non-decreasing in the conversion, so
    // the compliant conversions form a prefix and the search
    // finds the largest of them — until the year complies or
    // the conversion reaches $0. A breach that remains at
    // conversion $0 comes from the draws alone: the year
    // keeps that settlement and is flagged ceilingBreached
    // at assembly (see the RothYear field), never silently
    // shipped as compliant.
    if (
      yearCeilings &&
      ceilingsActive(yearCeilings) &&
      inWindow &&
      additional > 0 &&
      !respectsCeilings(settled.priced, additional)
    ) {
      const atZero = settleYear(0);
      if (respectsCeilings(atZero.priced, 0)) {
        let lo = 0;
        let hi = Math.round(additional * 100);
        let bestAdd = 0;
        let best = atZero;
        while (lo < hi) {
          const mid = Math.floor((lo + hi + 1) / 2);
          const candidate = settleYear(mid / 100);
          if (respectsCeilings(candidate.priced, mid / 100)) {
            lo = mid;
            bestAdd = mid / 100;
            best = candidate;
          } else {
            hi = mid - 1;
          }
        }
        additional = bestAdd;
        conversion = already + additional;
        settled = best;
      } else {
        additional = 0;
        conversion = already;
        settled = atZero;
      }
    }
    // M-5 — GUARDRAIL CHECK FOR THE GROW-BACKS: both
    // grow-backs below (the IRMAA sizer alignment and the
    // cliff-cap grow-back) bisect on the switched-on
    // ceilings only, so on a guardrail strategy they could
    // grow the conversion straight past the marginal-rate
    // guardrail the fill itself stopped at — on the sample
    // household's cliff + 22% guardrail shape the 2035 fill
    // stops at $16,300, yet the cliff grow-back landed the
    // year at $65,252.42 (the cliff itself), pricing the
    // guardrail and non-guardrail candidates identically
    // (the phantom variant) and pricing the grown dollars
    // at marginal rates above the 22% target. The check: a
    // candidate is guardrail-respecting only when the $100
    // step INTO its own total conversion, priced on the
    // candidate's own settled base (priceWith over the
    // candidate settlement's realized gains and pre-tax
    // draw — the same repricing base the year's effective
    // marginal rate is computed on), costs no more than
    // the guardrail target: the step's increase in federal
    // + state tax, which for a $100 step IS the effective
    // marginal rate in percent, exactly fillConversion's
    // step rule judged on the settled path the grown year
    // actually prices on (a candidate priced from $0 up is
    // not the year that settles — the settlement's gains
    // feedback moves the crossing, which is why the check
    // reads the candidate's own base, not the fill's). A
    // partial step at the very bottom (total under $100)
    // is judged on its pro-rated rate. With no guardrail
    // (guardrailTargetPct null — every non-guardrail
    // strategy) the check passes every candidate, so those
    // years price bit-identically to before.
    const guardrailStepOk = (
      candidate: ReturnType<typeof settleYear>,
      candidateTotal: number,
    ): boolean => {
      if (guardrailTargetPct == null) return true;
      if (candidateTotal <= 0) return true;
      const stepStart = Math.max(0, candidateTotal - 100);
      const below = priceWith(
        candidate.realizedGains,
        candidate.extraDraw +
          candidate.feedbackPretax +
          candidate.rothEarningsIncome +
          candidate.feedbackHsa,
        stepStart,
      );
      const stepRate =
        ((candidate.federalTax +
          candidate.stateTax -
          (below.federalTax + below.stateTax)) *
          100) /
        (candidateTotal - stepStart);
      return stepRate <= guardrailTargetPct + 0.005;
    };
    // Round-7 R7-5 (item K-1) — IRMAA SIZER ALIGNMENT: the
    // compliance checker measures MAGI against the TOP of the
    // capped tier (irmaaTierUpTo), but the fill + shrink-only
    // convergence could settle materially UNDER that line —
    // the re-solve prices the breaching settlement's gains
    // feedback, which overstates the gains at the final,
    // smaller conversion, so the shrink overshot (measured on
    // the saved IRMAA-Tier-1 scenario: 2030 conversion
    // $138,200, MAGI $251,059.91 against the $274,000 tier
    // top). When an IRMAA tier cap is switched on and the
    // settled year respects every ceiling with MAGI still
    // below the tier top, grow the conversion back by the
    // same cent-level bisection the checker-side searches
    // use: a settlement's MAGI is non-decreasing in the
    // conversion and respectsCeilings must hold at every
    // step, so the grown conversion lands MAGI at or under
    // the tier top — the same ceiling the sizer now targets
    // and the checker measures. Gated on the IRMAA cap: a
    // plan with no IRMAA cap (including the user's saved
    // plan) prices bit-identically to before.
    if (
      yearCeilings?.irmaaTierCap != null &&
      inWindow &&
      !bunchZero &&
      !eraZeroFill &&
      !forceZeroConversion &&
      respectsCeilings(settled.priced, additional)
    ) {
      const lawG = lawForYear(year);
      // Narrowed once: the gate above proves irmaaTierCap
      // non-null, and the local carries that proof into the
      // tierOk closure below (a `let` object's property
      // narrowing does not survive a closure boundary).
      const irmaaTierCap = yearCeilings.irmaaTierCap;
      const tierTop = irmaaTierUpTo(
        irmaaTierCap,
        effFilingStatus,
        lawG,
        year,
        inputs.inflationPct,
      );
      const maxAdditional = Math.max(
        0,
        Math.min(pretaxAfterRmd, preserveRoom),
      );
      // Cheap bound check: when another switched-on ceiling
      // is already met to the cent, no conversion growth can
      // respect it, so the search would only confirm the
      // current settlement — skip it (this keeps the
      // optimizer's many IRMAA-capped candidate years, most
      // of them bracket-bound, at their old cost).
      const atOtherCap = ((): boolean => {
        let taxableCap = Infinity;
        if (yearCeilings.bracketTopPct != null) {
          const idx = lawG.rates.indexOf(yearCeilings.bracketTopPct);
          if (idx >= 0) {
            taxableCap = Math.min(
              taxableCap,
              lawG.brackets[effFilingStatus][idx] ?? Infinity,
            );
          }
        }
        if (yearCeilings.ltcgZeroCap) {
          taxableCap = Math.min(taxableCap, lawG.ltcgZeroTop[effFilingStatus]);
        }
        if (
          Number.isFinite(taxableCap) &&
          settled.priced.taxableIncome >= taxableCap - 0.005
        ) {
          return true;
        }
        if (
          yearCeilings.magiCap != null &&
          settled.priced.magi >= yearCeilings.magiCap - 0.005
        ) {
          return true;
        }
        if (
          yearCeilings.acaCliffCap &&
          acaTargetDollars != null &&
          settled.priced.acaMagi >= acaTargetDollars - 0.005
        ) {
          return true;
        }
        return false;
      })();
      if (
        Number.isFinite(tierTop) &&
        settled.priced.magi < tierTop - 0.005 &&
        additional < maxAdditional &&
        !atOtherCap
      ) {
        // The grown year must also CLASSIFY at or under the
        // capped tier: respectsCeilings carries a half-cent
        // tolerance, but irmaaTierFor classifies on the exact
        // boundary, so a candidate a fraction of a cent over
        // the deflated tier top would price the NEXT tier's
        // surcharges while claiming the cap. The sizer targets
        // the line as the checker measures it — classification
        // included.
        const tierOk = (p: PriceYearResult): boolean =>
          irmaaTierFor(
            p.magi,
            effFilingStatus,
            lawG,
            year,
            inputs.inflationPct,
          ) <= irmaaTierCap;
        let lo = 0;
        let hi = Math.round((maxAdditional - additional) * 100);
        let bestAdd = additional;
        let best = settled;
        while (lo < hi) {
          const mid = Math.floor((lo + hi + 1) / 2);
          const candidate = settleYear(additional + mid / 100);
          if (
            respectsCeilings(candidate.priced, additional + mid / 100) &&
            tierOk(candidate.priced) &&
            guardrailStepOk(candidate, already + additional + mid / 100)
          ) {
            lo = mid;
            bestAdd = additional + mid / 100;
            best = candidate;
          } else {
            hi = mid - 1;
          }
        }
        if (bestAdd > additional) {
          additional = bestAdd;
          conversion = already + additional;
          settled = best;
        }
      }
    }
    // Cliff-cap convergence for the spending draw itself
    // (M-1 fix): when the settled year still sits over the ACA
    // cliff and the conversion has already been shrunk as far
    // as the loop above takes it (to $0 outside the window, or
    // to the leftover room inside it), the remaining breach
    // can only come from the capped draw plus the gains its
    // spill realized in later buckets — gains that settle only
    // inside a full settlement (the tax payment taken from
    // Taxable before the draws, and the spill draws the capped
    // draw displaces), so the pre-settlement cap arithmetic
    // cannot see them all. The pre-fix tightening stepped the
    // cap down by the whole excess per pass, but every $1 cut
    // removes only $(1 − gain rate) of MAGI — the spill draw
    // that replaces the cut adds its gains back — so six
    // passes converged only geometrically and still left the
    // year over the cliff, forfeiting the credit the cap
    // exists to protect. The fix solves the cap exactly, the
    // way fillConversion solves the conversion: a settlement's
    // ACA MAGI is non-decreasing in the draw cap (a $1 larger
    // draw adds $1 of ordinary income and removes at most $1
    // of spill draws priced at a gain rate in [0, 1], and the
    // Social Security phase-in can only damp the rise), so the
    // caps whose settlements respect the cliff form a prefix
    // and a binary search over integer cents finds the largest
    // of them. Bounded — at most 1 + ⌈log2(draw in cents)⌉
    // settlements — and deterministic (settleYear is pure in
    // its arguments), landing the year on the cliff to the
    // cent. When even a $0 draw settles over the cliff,
    // mandatory income (an RMD, Social Security) alone
    // breaches it and no draw cap can land the year: the year
    // then keeps the legacy stepped tightening, bit-identical
    // to before — it settles over, credit $0, and mandatory
    // income is never reduced to chase the line. Runs only
    // when the cliff cap is on and ACA is active; with the cap
    // off this block never executes and the year settles
    // exactly as before. The line this block lands on is the
    // year's effective target (acaTargetDollars — the true
    // cliff less any safety buffer), so a buffered year is
    // tightened to cliff − buffer, not to the cliff itself.
    // The target is stated non-null alongside the cliff — it
    // is non-null exactly when the cliff is — so the checker
    // sees the proof without a cast, in this block and every
    // comparison below it. The conjunct is implied, so the
    // branch taken never changes.
    if (
      yearCeilings?.acaCliffCap === true &&
      acaCliffDollars != null &&
      acaTargetDollars != null &&
      settled.extraDraw > 0 &&
      settled.priced.acaMagi > acaTargetDollars + 0.005
    ) {
      const atZeroDraw = settleYear(additional, 0);
      if (atZeroDraw.priced.acaMagi <= acaTargetDollars + 0.005) {
        // Satisfiable from the draw: binary-search the largest
        // cent-exact cap whose settlement respects the cliff.
        // Invariants: lo is feasible (its settlement is kept
        // in `best`); hi starts at the settled draw itself,
        // whose settlement is the breaching one above.
        let lo = 0;
        let hi = Math.round(settled.extraDraw * 100);
        let best = atZeroDraw;
        while (lo < hi) {
          const mid = Math.floor((lo + hi + 1) / 2);
          const candidate = settleYear(additional, mid / 100);
          if (candidate.priced.acaMagi <= acaTargetDollars + 0.005) {
            lo = mid;
            best = candidate;
          } else {
            hi = mid - 1;
          }
        }
        settled = best;
      } else {
        // Not satisfiable from the draw (mandatory income alone
        // breaches): the legacy stepped tightening, unchanged.
        let drawCap = settled.extraDraw;
        for (let pass = 0; pass < 6; pass++) {
          const excess = settled.priced.acaMagi - acaTargetDollars;
          if (excess <= 0.005 || drawCap <= 0) break;
          const nextCap = Math.max(0, drawCap - excess);
          if (nextCap >= drawCap) break;
          drawCap = nextCap;
          settled = settleYear(additional, drawCap);
        }
      }
    }
    // CLIFF-CAP GROW-BACK (re-audit round 3, MUST-1;
    // ungated by SHOULD-1): in a cliff-capped year the
    // conversion is the filler the strategy means to land
    // on the cliff — but the convergence loop and the R7-4
    // clamp above only ever SHRINK the conversion (their
    // re-solve prices the breaching settlement's gains as if
    // fixed, which overstates the gains at the final,
    // smaller conversion), so a year could settle materially
    // UNDER the cliff and strand conversion room. Three
    // settlement shapes strand it: a spend-from-cash year,
    // whose cash-paid share shrinks the pre-tax spending
    // draw below the cliff room (the shape this block
    // originally served); a premium-reconciliation year
    // (MUST-1), where the breaching settlement's credit
    // collapses to $0, its funded need jumps by the full
    // benchmark premium, and the taxable sales funding that
    // need realize gains large enough that the re-solve
    // returns ~$0 and the loop stops there, even though a
    // smaller conversion, settled on its own, keeps the
    // credit and lands on the cliff; and — the SHOULD-1
    // residual — a plain cliff-capped year with neither
    // shape, whose fill does not collapse but still stops
    // short: its re-solve prices the breaching settlement's
    // gains feedback as if fixed at every step down, so the
    // shrink converges to a landing under the cliff (on the
    // sample household's reconciliation-off shape, 2030
    // settled $11,180 under its cliff) even though the
    // conversion room and pre-tax balance to land on the
    // cliff remain. The grow-back is therefore NOT gated on
    // the settlement shape: in ANY cliff-capped year whose
    // settled conversion respects every switched-on ceiling
    // with ACA MAGI still below the year's effective cliff
    // target, grow the conversion back (the R7-5 IRMAA
    // grow-back above is the same shape, gated on its own
    // cap): a settlement's ACA MAGI is non-decreasing in the
    // conversion, so the conversions whose settlements
    // respect every switched-on ceiling form a prefix and a
    // binary search over integer cents finds the largest of
    // them — landing the capped year on the cliff to the
    // cent, credit intact, exactly the way the draw-cap
    // search above lands a draw-filled year. M-5: on a
    // guardrail strategy the search's feasibility predicate
    // also carries guardrailStepOk, so the grown year never
    // lands above the marginal-rate guardrail (see the
    // helper above the IRMAA grow-back).
    if (
      yearCeilings?.acaCliffCap === true &&
      acaCliffDollars != null &&
      acaTargetDollars != null &&
      inWindow &&
      !bunchZero &&
      !eraZeroFill &&
      !forceZeroConversion &&
      respectsCeilings(settled.priced, additional) &&
      settled.priced.acaMagi < acaTargetDollars - 0.005
    ) {
      const maxAdditional = Math.max(
        0,
        Math.min(pretaxAfterRmd, preserveRoom),
      );
      // Cheap bound check (the R7-5 shape): when another
      // switched-on ceiling is already met to the cent, no
      // conversion growth can respect it, so the search would
      // only confirm the current settlement — skip it (this
      // keeps the optimizer's many cliff-capped candidate
      // years, most of them bracket-bound, at their old cost).
      const atOtherCap = ((): boolean => {
        const lawC = lawForYear(year);
        let taxableCap = Infinity;
        if (yearCeilings.bracketTopPct != null) {
          const idx = lawC.rates.indexOf(yearCeilings.bracketTopPct);
          if (idx >= 0) {
            taxableCap = Math.min(
              taxableCap,
              lawC.brackets[effFilingStatus][idx] ?? Infinity,
            );
          }
        }
        if (yearCeilings.ltcgZeroCap) {
          taxableCap = Math.min(taxableCap, lawC.ltcgZeroTop[effFilingStatus]);
        }
        if (
          Number.isFinite(taxableCap) &&
          settled.priced.taxableIncome >= taxableCap - 0.005
        ) {
          return true;
        }
        let magiCap = Infinity;
        if (yearCeilings.irmaaTierCap != null) {
          magiCap = Math.min(
            magiCap,
            irmaaTierUpTo(
              yearCeilings.irmaaTierCap,
              effFilingStatus,
              lawC,
              year,
              inputs.inflationPct,
            ),
          );
        }
        if (yearCeilings.magiCap != null) {
          magiCap = Math.min(magiCap, yearCeilings.magiCap);
        }
        if (
          Number.isFinite(magiCap) &&
          settled.priced.magi >= magiCap - 0.005
        ) {
          return true;
        }
        return false;
      })();
      if (additional < maxAdditional && !atOtherCap) {
        let lo = 0;
        let hi = Math.round((maxAdditional - additional) * 100);
        let bestAdd = additional;
        let best = settled;
        while (lo < hi) {
          const mid = Math.floor((lo + hi + 1) / 2);
          const candidate = settleYear(additional + mid / 100);
          if (
            candidate.priced.acaMagi <= acaTargetDollars + 0.005 &&
            respectsCeilings(candidate.priced, additional + mid / 100) &&
            guardrailStepOk(candidate, already + additional + mid / 100)
          ) {
            lo = mid;
            bestAdd = additional + mid / 100;
            best = candidate;
          } else {
            hi = mid - 1;
          }
        }
        if (bestAdd > additional) {
          additional = bestAdd;
          conversion = already + additional;
          settled = best;
        }
      }
    }
    let priced = settled.priced;
    let federalTax = settled.federalTax;
    let stateTax = settled.stateTax;
    // UNPAID TAX (round-5 fix 1): the kept settlement's unpaid
    // remainder; the harvest's own tax-delta chain below adds
    // any remainder of its own. Reported on the year as
    // unpaidTax (and inside funding) — never dropped.
    let unpaidTaxYear = settled.unpaidTax;
    const penalty = settled.penalty;
    const realizedGains = settled.realizedGains;
    const extraDraw = settled.extraDraw;
    // The settled year's priced pre-tax income beyond the
    // spending draw: the pre-tax debits that paid the year's
    // tax (the settlement iteration's feedback). Every
    // re-pricing of the settled year below (the harvest, the
    // marginal reprice, the fill caps) includes it, so those
    // pricings describe the same year the settlement settled.
    const feedbackPretax = settled.feedbackPretax;
    // HSA (Engine Review C9, Build 4 — W2-D1): the settled
    // year's priced HSA distribution income — the HSA
    // debits that paid the year's tax (the settlement
    // iteration's feedback, like feedbackPretax above).
    // Every re-pricing below includes it beside
    // feedbackPretax, so those pricings describe the same
    // year the settlement settled.
    const feedbackHsa = settled.feedbackHsa;
    let pretaxBalP = settled.pretaxBalP;
    let pretaxBalS = settled.pretaxBalS;
    // RULE-OF-55 (C9 Build 1): the kept settlement's eligible
    // remainders — the year's eligible ledger from here on.
    // null stays null (unanswered); a number drifts with the
    // balances below. The harvest's pre-tax legs debit it
    // eligible-first, like every other pre-tax outflow.
    let eligEndP = settled.eligBalP;
    let eligEndS = settled.eligBalS;
    let rothBal = settled.rothBal;
    // ROTH LEDGERS (Engine Review C9, Build 2 — W3): the kept
    // settlement's ledger copies become the year's ledgers —
    // committed exactly like the balances beside them (the
    // settlement's copies are fresh clones, so the assignment
    // aliases nothing live). The year's Roth earnings income
    // starts at the settlement's priced figure — the spending
    // draws' earnings plus the assumed tax-debit-leg feedback
    // — and the harvest below adds its own legs' earnings to
    // it. The year's unknown flag starts at the settlement's
    // and the harvest OR-s its own legs' flag into it below.
    rothLedP = settled.rothLedP;
    rothLedS = settled.rothLedS;
    let rothEarningsIncome = settled.rothEarningsIncome;
    let rothBasisUnknownYear = settled.rothBasisUnknown;
    let taxableBal = settled.taxableBal;
    // HSA (Engine Review C9, Build 4 — W2-D1): the kept
    // settlement's HSA balance — committed exactly like the
    // balances beside it, then grown at the year's rate
    // below. Before this build the year-level HSA was never
    // reduced by any settlement, so it grew untouched even
    // while tax went unpaid.
    hsa = settled.hsaBal;

    // Gain harvesting (the strategy's gainsHarvest toggle):
    // AFTER the year's draws and conversions have settled,
    // sell and immediately rebuy taxable holdings to realize
    // gains into the year's REMAINING 0% capital-gains space.
    // The sale and rebuy cancel out — no balance moves — but
    // the year's priced gains (and with them MAGI and ACA
    // MAGI) rise by the harvested amount and the basis ledger
    // steps up by the same amount, so the harvested gain is
    // never taxed later. The amount is the largest that keeps
    // every harvested dollar inside the 0% band (the settled
    // year's gains at 15% / 20% must not grow), respects every
    // ceiling the strategy carries (taxable-income caps, the
    // IRMAA tier cap and custom MAGI cap on MAGI, the ACA
    // cliff on ACA MAGI when the cliff cap is on), and never
    // exceeds the available unrealized gain (balance − basis
    // dollars after this year's draws reduced the ledger
    // pro-rata). In a high-income year the
    // leftover 0% space is zero and the harvest is zero —
    // self-limiting, no separate on/off years. The search is
    // over integer cents against priceYear itself (the same
    // predicate shape fillConversion binary-searches): each
    // check is monotone in the harvested amount, because one
    // more harvested dollar can only add to MAGI / ACA MAGI /
    // taxable income and can pull more Social Security into
    // taxable income, never less. Any tax the harvest's own
    // feedback creates (a higher taxable-SS share, state tax
    // on the higher taxable income) is paid exactly like
    // settleYear's reprice delta: from Taxable, then down the
    // debit chain — and any remainder the chain cannot cover
    // is counted in the year's unpaid tax (round-5 fix 1),
    // never silently dropped.
    let gainsHarvested = 0;
    // HARVEST DIAGNOSTIC (S-2): defaults describe a year
    // whose harvest never entered the tax-delta iteration
    // (toggle off, no available gain, or a non-positive
    // delta settled exactly) — residual 0, converged.
    let harvestTaxResidualCents = 0;
    let harvestTaxConverged = true;
    let harvestTaxIterations = 0;
    let harvestTaxStopReason: RothYear["harvestTaxStopReason"] =
      "no-tax-delta";
    // (Engine Review C3, C3-V1): the gain the harvest's own
    // tax-payment sale realizes (pay − basis removed), $0
    // when the harvest pays no tax from Taxable. It is priced
    // income of the year — the fixed-point reprice above
    // prices it — so the year's gross-gains total below
    // (detail.ltcg and the year-end loss ledger) carries it
    // beside the harvested gain.
    let harvestPaySaleGains = 0;
    // YEAR FUNDING capture for the harvest's own reprice delta
    // (display only): the kept settlement's tax channels plus
    // these amounts are the year's gross tax funding.
    let fundHarvestTaxTaxable = 0;
    let fundHarvestTaxPretax = 0;
    let fundHarvestTaxRoth = 0;
    // Commit the year's basis ledger. On a drift run the
    // settlement's own mirror IS the ledger — it tracked every
    // outflow pro-rata and every inflow dollar-for-dollar —
    // clamped to the settled balance as a float-dust guard on
    // the 0 ≤ basis ≤ balance invariant. On the legacy
    // (blank-basis) path the ledger keeps its pre-drift
    // harvest-only update, clamped the same way: the year's
    // gain-realizing draws reduce it pro-rata at the flat
    // basis %, and with the toggle off it moves nothing that
    // is priced — it is the year's detail figure only.
    if (driftOn) {
      // With basis tiers, the kept settlement's tier copy IS
      // the ledger: commit it — reconciled to the settled
      // balance as a ledger in its own right, not only through
      // the scalar below: the tier balances summing to the
      // settled taxable balance and every tier's basis floored
      // at $0 (never capped at its balance — a tier's basis is
      // dollars paid and may exceed its balance when the tier
      // is underwater or its reinvested yield outran its
      // return), so the growth step's re-derivation of the
      // scalar from the tier sum can never resurrect a basis
      // the scalar clamp had cut. The scalar basis then
      // follows as the reconciled ledger's total.
      if (tiersActive && settled.tierEnd) {
        tierState = settled.tierEnd.map((t) => ({ ...t }));
        clampTierLedgerToBalance(tierState, taxableBal);
        taxableBasisDollars = tierState.reduce((s, t) => s + t.basis, 0);
      } else {
        // The settled basis end, floored at $0 — never capped
        // at the settled balance: the basis is dollars paid
        // and may exceed the balance when the year left the
        // pool underwater. Capping it here would destroy paid
        // basis and invent a gain on recovery.
        taxableBasisDollars = Math.max(0, settled.taxableBasisEnd);
      }
    } else {
      // Legacy path: the pre-drift harvest-only update, plus
      // the year's reinvested yield (display-only here, like
      // the rest of this ledger — no priced figure reads it),
      // floored at $0. Never capped at the settled balance:
      // when the yields outrun the return the counter can
      // carry a basis above the balance it describes, and
      // that is the true basis — dollars paid, not a share
      // of the balance. (Engine Review C3, NICE-1: the
      // flat-% removal covers the tax legs' Taxable sales
      // too — settled.taxableTaxLegs — not only the priced
      // draws; before this fix the reprice-delta pay's basis
      // share was omitted and the display overstated by
      // exactly that share, e.g. +$1,876.53 in year 1 of a
      // state-5% run.)
      taxableBasisDollars = Math.max(
        0,
        taxableBasisDollars -
          (settled.taxableDrawn + settled.taxableTaxLegs) * basisPctClamped +
          yieldTotal,
      );
    }
    // SPEND-FROM-CASH sleeve commit: the kept settlement's own
    // sleeve mirror becomes the plan's sleeve, clamped to the
    // settled balance (THE SLEEVE INVARIANT). The harvest below
    // can still shrink it (its tax payment is a pool debit like
    // any other); nothing here or there ever raises it.
    if (spendCashPct > 0) {
      sleeveDollars = Math.min(
        Math.max(0, settled.sleeveEnd),
        Math.max(0, taxableBal),
      );
    }
    if (harvestOn) {
      const availableGain = Math.max(0, taxableBal - taxableBasisDollars);
      if (availableGain > 0) {
        const lawH = lawForYear(year);
        const fsH = effFilingStatus;
        // Taxable-income limits the harvest must respect: the
        // bracket top and the 0%-gains top when the strategy
        // carries them (the 0% band predicate below enforces
        // the 0% top in all cases).
        let taxableLimit = Infinity;
        if (yearCeilings?.bracketTopPct != null) {
          const idx = lawH.rates.indexOf(yearCeilings.bracketTopPct);
          if (idx >= 0) {
            taxableLimit = Math.min(
              taxableLimit,
              lawH.brackets[fsH][idx] ?? Infinity,
            );
          }
        }
        if (yearCeilings?.ltcgZeroCap) {
          taxableLimit = Math.min(taxableLimit, lawH.ltcgZeroTop[fsH]);
        }
        // MAGI limits: the IRMAA tier cap (same deflated
        // top-of-tier boundary as everywhere else) and the
        // custom MAGI cap.
        let magiLimit = Infinity;
        if (yearCeilings?.irmaaTierCap != null) {
          magiLimit = Math.min(
            magiLimit,
            irmaaTierUpTo(
              yearCeilings.irmaaTierCap,
              fsH,
              lawH,
              year,
              inputs.inflationPct,
            ),
          );
        }
        if (yearCeilings?.magiCap != null) {
          magiLimit = Math.min(magiLimit, yearCeilings.magiCap);
        }
        const acaLimit =
          yearCeilings?.acaCliffCap === true &&
          acaCliffDollars != null &&
          acaTargetDollars != null
            ? acaTargetDollars
            : Infinity;
        const settledAt15 = priced.gainsAt15;
        const settledAt20 = priced.gainsAt20;
        const harvestFits = (h: number): boolean => {
          // ROTH EARNINGS INCOME (Engine Review C9, Build 2
          // — W3): the settled year's Roth earnings ride the
          // ordinary-income dial beside the pre-tax draw, so
          // the harvest's ceiling checks price the year as
          // settled (no §72(t) facts ride this dial — income
          // only, never a penalty). HSA (Engine Review C9,
          // Build 4 — W2-D1): the settled year's HSA
          // distribution income rides the same dial beside
          // them, for the same reason.
          const p = priceWith(realizedGains + h, extraDraw + feedbackPretax + rothEarningsIncome + feedbackHsa, conversion);
          return (
            p.gainsAt15 <= settledAt15 + 0.005 &&
            p.gainsAt20 <= settledAt20 + 0.005 &&
            p.taxableIncome <= taxableLimit + 0.005 &&
            p.magi <= magiLimit + 0.005 &&
            p.acaMagi <= acaLimit + 0.005
          );
        };
        if (harvestFits(0)) {
          let lo = 0;
          let hi = Math.floor(availableGain * 100);
          while (lo < hi) {
            const mid = Math.floor((lo + hi + 1) / 2);
            if (harvestFits(mid / 100)) {
              lo = mid;
            } else {
              hi = mid - 1;
            }
          }
          if (lo > 0) {
            gainsHarvested = lo / 100;
            const hp = priceWith(
              realizedGains + gainsHarvested,
              extraDraw + feedbackPretax + rothEarningsIncome + feedbackHsa,
              conversion,
            );
            // The settled (pre-harvest) tax — the baseline every
            // harvest delta below is measured against.
            const settledFederalTax = federalTax;
            const settledStateTax = stateTax;
            const delta0 = r2(
              hp.federalTax + hp.stateTax - (settledFederalTax + settledStateTax),
            );
            if (delta0 > 0) {
              // (Engine Review C3, C3-V1 + W5-C1): the harvest's
              // tax delta is paid by selling Taxable shares (then
              // pre-tax, then Roth), and that payment itself
              // creates income — the Taxable sale realizes
              // gains, the pre-tax leg is ordinary income — so
              // the delta must be re-priced to a fixed point,
              // exactly as settleYearOnce re-prices the
              // settlement's own tax payments. The pre-fix code
              // committed hp (priced WITHOUT the payment legs'
              // income) and never re-priced, understating the
              // year's tax by the payment legs' tax.
              //
              // The payment legs are derived from a SNAPSHOT of
              // the pre-payment state (balances, basis, tiers),
              // never from mutated state: each iteration
              // re-derives the legs from its assumed delta,
              // re-prices with the legs' income, and repeats
              // until the assumed and created deltas agree to
              // the cent (tolerance 1¢, the settleYearOnce
              // pattern; bounded at 100 iterations, cycle-safe
              // via a seen set, keeping the closest round —
              // the best iterated state — exactly as
              // settleYearOnce does). The harvested amount hv
              // is NOT re-solved against the payment-leg
              // income: the harvest still fills to the cap on
              // priced gains; only the tax its payment creates
              // is now priced.
              //
              // (W5-C1 ordering): the step-up lands BEFORE the
              // pay sale — the harvest is a sale + immediate
              // rebuy, so the pay sale sells from the
              // post-step-up pool at the post-step-up ratio
              // (basis + hv) / balance (single pool) or after
              // stepUpTiers (tiers). The pre-fix order sold
              // first at the pre-harvest ratio and still landed
              // the full step-up, overstating the basis by
              // pay × hv / balance.
              const balPre = taxableBal;
              const basisPre = taxableBasisDollars;
              const tiersPre =
                tiersActive && tierState
                  ? tierState.map((t) => ({ ...t }))
                  : null;
              const pretaxPPre = pretaxBalP;
              const pretaxSPre = pretaxBalS;
              const rothPre = rothBal;
              // ROTH ORDERING (Engine Review C9, Build 2 —
              // W3): the harvest's Roth leg is a distribution
              // too — each trial legsFor call debits a FRESH
              // CLONE of the committed ledgers (the function
              // stays pure, snapshot-based like the pre-tax
              // legs above), so the trial's earnings income
              // and unknown flag describe exactly the leg the
              // committed round will take. The ages are the
              // ledger-side ages (see settleRound's rothAgeP
              // / rothAgeS): the survivor's age once combined.
              const rothLedPreP = cloneRothOwnerLedger(rothLedP);
              const rothLedPreS = cloneRothOwnerLedger(rothLedS);
              const harvestRothAgeP = isSurvivorYear
                ? survWho === "spouse"
                  ? survivorAge
                  : null
                : age;
              const harvestRothAgeS = isSurvivorYear
                ? survWho === "primary"
                  ? survivorAge
                  : null
                : spouseAge;
              const legsFor = (delta: number) => {
                const pay = Math.min(delta, Math.max(0, balPre));
                let paySaleGains = 0;
                let tierCopy: typeof tiersPre = null;
                if (pay > 0 && balPre > 0) {
                  if (tiersPre) {
                    tierCopy = tiersPre.map((t) => ({ ...t }));
                    // Step-up FIRST, then the pay sale from the
                    // stepped-up ledger, highest-ratio first.
                    stepUpTiers(tierCopy, gainsHarvested);
                    paySaleGains = r2(
                      sellFromTiers(tierCopy, pay, "highest"),
                    );
                  } else {
                    // Post-step-up ratio: the rebuy has already
                    // raised the basis by the harvested amount.
                    const ratioPost =
                      (basisPre + gainsHarvested) / balPre;
                    paySaleGains = r2(pay * (1 - ratioPost));
                  }
                }
                let rest = delta - pay;
                const fromP = Math.min(rest, Math.max(0, pretaxPPre));
                rest -= fromP;
                const fromS = Math.min(rest, Math.max(0, pretaxSPre));
                rest -= fromS;
                const preTaxLeg = fromP + fromS;
                const fromR = Math.min(rest, Math.max(0, rothPre));
                const unpaid = Math.max(0, rest - fromR);
                // The Roth leg's earnings income (ordinary
                // income, priced in the iteration below) and
                // whether it priced on unknown composition.
                // NO penalty on this leg — the same scope
                // decision as the pre-tax legs above (a tax
                // payment's penalty would feed back into
                // further distributions).
                // NO HSA LEG (Engine Review C9, Build 4 —
                // W2-D1, deliberate scope): the harvest's
                // chain stops at Roth, like the settlement's
                // chain did before this build — the harvest
                // prices its delta through its own trial
                // fixed point, and an HSA leg there would
                // need its distribution income and its
                // §223(f)(4) additional tax folded into that
                // delta iteration, a second design, not this
                // build's debitUnpaid leg. A harvest delta
                // the chain cannot cover still lands in the
                // year's unpaid tax honestly; the forced-
                // exhaustion march's harvest is $0, so the
                // audit's defect is entirely in debitUnpaid.
                const rothTrial = debitRothLedgers(
                  cloneRothOwnerLedger(rothLedPreP),
                  cloneRothOwnerLedger(rothLedPreS),
                  fromR,
                  {
                    year,
                    agePrimary: harvestRothAgeP ?? age,
                    ageSpouse: harvestRothAgeS,
                  },
                );
                return {
                  pay,
                  paySaleGains,
                  tierCopy,
                  fromP,
                  fromS,
                  preTaxLeg,
                  fromR,
                  unpaid,
                  rest,
                  rothEarningsIncome: rothTrial.income,
                  rothUnknown: rothTrial.unknown,
                };
              };
              let delta = delta0;
              let legs = legsFor(delta);
              let bestDelta = delta;
              let bestLegs = legs;
              let bestPriced = hp;
              let bestDiff = Infinity;
              // S-2 diagnostic: the committed round's priced
              // delta beside its assumed delta, the round
              // count, and why the iteration stopped.
              let bestNewDelta = delta0;
              let harvestIterations = 0;
              let harvestStop: RothYear["harvestTaxStopReason"] =
                "iteration-limit";
              const seenDeltas = new Set<number>();
              for (let iter = 0; iter < 100; iter++) {
                harvestIterations = iter + 1;
                const p = priceWith(
                  realizedGains + gainsHarvested + legs.paySaleGains,
                  extraDraw +
                    feedbackPretax +
                    rothEarningsIncome +
                    feedbackHsa +
                    legs.preTaxLeg +
                    legs.rothEarningsIncome,
                  conversion,
                );
                const newDelta = r2(
                  p.federalTax +
                    p.stateTax -
                    (settledFederalTax + settledStateTax),
                );
                const diff = Math.abs(newDelta - delta);
                if (diff < bestDiff) {
                  bestDiff = diff;
                  bestDelta = delta;
                  bestLegs = legs;
                  bestPriced = p;
                  bestNewDelta = newDelta;
                }
                if (diff <= 0.01) {
                  harvestStop = "converged";
                  break;
                }
                if (seenDeltas.has(newDelta)) {
                  harvestStop = "repeated-delta";
                  break;
                }
                seenDeltas.add(newDelta);
                delta = newDelta;
                legs = legsFor(delta);
              }
              // Commit the converged (or, on a cycle / the
              // iteration limit, the closest) round: its
              // pricing IS the year's priced tax, its legs ARE
              // the debits taken. The ACA credit kept below
              // (acaCreditFor on priced.acaMagi) and the
              // lookback write (priced.magi) therefore read
              // the converged MAGI, not the pre-payment one.
              priced = bestPriced;
              federalTax = bestPriced.federalTax;
              stateTax = bestPriced.stateTax;
              harvestPaySaleGains = bestLegs.paySaleGains;
              const pay = bestLegs.pay;
              // The step-up has already landed inside the
              // committed ledger: single-pool, the basis is
              // the pre-harvest basis plus the harvested
              // amount less the basis the pay sale removed
              // at the post-step-up ratio; tiers, the
              // committed copy already carries step-up then
              // sale. (The min(basis, balance) cap below
              // stays inside this hv > 0 branch, as before.)
              if (pay > 0 && balPre > 0) {
                if (bestLegs.tierCopy) {
                  tierState = bestLegs.tierCopy;
                  taxableBasisDollars = tierState.reduce(
                    (sum, t) => sum + t.basis,
                    0,
                  );
                } else {
                  const basisRemoved = pay - bestLegs.paySaleGains;
                  taxableBasisDollars = Math.max(
                    0,
                    basisPre + gainsHarvested - basisRemoved,
                  );
                }
              } else if (tiersActive && tierState) {
                stepUpTiers(tierState, gainsHarvested);
                taxableBasisDollars = tierState.reduce(
                  (sum, t) => sum + t.basis,
                  0,
                );
              } else {
                taxableBasisDollars = basisPre + gainsHarvested;
              }
              taxableBal -= pay;
              fundHarvestTaxTaxable += pay;
              // The harvest's tax payment is a pool debit: the
              // sleeve shrinks by the cash it took (the cash
              // tier's new balance in tiers mode — the sale
              // above already moved it; in the single pool the
              // debit is attributed to the non-cash portion
              // first, measured against the pre-payment
              // balance).
              if (spendCashPct > 0 && sleeveDollars > 0 && pay > 0) {
                if (tiersActive && tierState && cashTierIndex >= 0) {
                  sleeveDollars = Math.max(0, tierAt(tierState, cashTierIndex).bal);
                } else if (taxableBal + pay > 0) {
                  const poolBeforePay = taxableBal + pay;
                  sleeveDollars = Math.max(
                    0,
                    sleeveDollars -
                      Math.max(
                        0,
                        pay - Math.max(0, poolBeforePay - sleeveDollars),
                      ),
                  );
                }
              }
              // The debit chain below pays the ASSUMED delta
              // of the committed round (bestDelta), not the
              // initial delta0 — on convergence they are the
              // same to the cent; on the best-round fallback
              // they are the round's own assumed delta,
              // matching the pricing committed above.
              const restAfterPretax =
                bestDelta - pay - bestLegs.fromP - bestLegs.fromS;
              pretaxBalP -= bestLegs.fromP;
              pretaxBalS -= bestLegs.fromS;
              fundHarvestTaxPretax += bestLegs.fromP + bestLegs.fromS;
              // RULE-OF-55 (C9 Build 1): the harvest's pre-tax
              // tax-payment legs move the ledger (eligible-
              // first) and carry NO penalty — the same scope
              // decision as the settlement's debitUnpaid legs.
              if (eligEndP != null) eligEndP = Math.max(0, eligEndP - bestLegs.fromP);
              if (eligEndS != null) eligEndS = Math.max(0, eligEndS - bestLegs.fromS);
              if (restAfterPretax > 0) {
                fundHarvestTaxRoth += bestLegs.fromR;
                // ROTH ORDERING (Engine Review C9, Build 2 —
                // W3): the committed Roth leg debits the
                // year's ledgers for real — the same amount
                // the trial legs priced, so the committed
                // income is the trial's income. Its earnings
                // join the year's Roth earnings income; an
                // unknown-composition leg sets the year's flag.
                // NO penalty on this leg (see legsFor above).
                const harvestRothOut = debitRothLedgers(
                  rothLedP,
                  rothLedS,
                  restAfterPretax,
                  {
                    year,
                    agePrimary: harvestRothAgeP ?? age,
                    ageSpouse: harvestRothAgeS,
                  },
                );
                rothBal = Math.max(0, rothBal - harvestRothOut.drawn);
                rothEarningsIncome = r2(
                  rothEarningsIncome + harvestRothOut.income,
                );
                if (harvestRothOut.unknown) rothBasisUnknownYear = true;
              }
              // S-2: surface the committed round's signed
              // residual and settle it (see
              // harvestResidualSettlement). The chain's
              // unpaid remainder (round-5 fix 1: whatever
              // even the Roth leg could not cover is still
              // owed) settles together with the residual —
              // a positive residual beyond tolerance joins
              // unpaid tax instead of being absorbed as if
              // paid, a negative one offsets the remainder
              // and refunds any excess into Taxable at 100%
              // basis like the harvest-credit inflow. Within
              // tolerance this is exactly the pre-S-2
              // accounting.
              const harvestResidual = r2(bestNewDelta - bestDelta);
              harvestTaxResidualCents = Math.round(harvestResidual * 100);
              harvestTaxConverged = Math.abs(harvestResidual) <= 0.01;
              harvestTaxIterations = harvestIterations;
              harvestTaxStopReason = harvestStop;
              const residualSettlement = harvestResidualSettlement(
                harvestResidual,
                bestLegs.unpaid,
              );
              unpaidTaxYear = r2(
                unpaidTaxYear + residualSettlement.unpaidTaxAdd,
              );
              if (residualSettlement.refundCredit > 0) {
                taxableBal += residualSettlement.refundCredit;
                fundHarvestTaxTaxable -= residualSettlement.refundCredit;
                if (tiersActive && tierState) {
                  buyIntoTiers(tierState, residualSettlement.refundCredit);
                  taxableBasisDollars = tierState.reduce(
                    (sum, t) => sum + t.basis,
                    0,
                  );
                } else {
                  taxableBasisDollars += residualSettlement.refundCredit;
                }
              }
              // The step-up can never carry the basis past the
              // balance it steps up within.
              taxableBasisDollars = Math.min(
                taxableBasisDollars,
                Math.max(0, taxableBal),
              );
            } else {
              priced = hp;
              federalTax = hp.federalTax;
              stateTax = hp.stateTax;
              if (delta0 < 0) {
                taxableBal += -delta0;
                fundHarvestTaxTaxable += delta0;
                // A harvest credit is after-tax money in: with
                // tiers it lands at 100% basis like any inflow.
                if (tiersActive && tierState) {
                  buyIntoTiers(tierState, -delta0);
                  taxableBasisDollars = tierState.reduce(
                    (s, t) => s + t.basis,
                    0,
                  );
                } else {
                  taxableBasisDollars += -delta0;
                }
              }
              // The step-up: the harvest sold from the
              // lowest-ratio tier (the gains live there) and the
              // rebuy lands at full basis on those same shares —
              // with tiers, the lowest tiers' basis rises by the
              // harvested amount, capped at each tier's own
              // unrealized gain; single-pool, the ledger rises
              // by the amount outright.
              if (tiersActive && tierState) {
                stepUpTiers(tierState, gainsHarvested);
                taxableBasisDollars = tierState.reduce(
                  (s, t) => s + t.basis,
                  0,
                );
              } else {
                taxableBasisDollars += gainsHarvested;
              }
              // The step-up can never carry the basis past the
              // balance it steps up within.
              taxableBasisDollars = Math.min(
                taxableBasisDollars,
                Math.max(0, taxableBal),
              );
            }
          }
        }
      }
    }

    // The harvest's own flows (a tax payment out, a credit in)
    // leave the sleeve within the balance it describes.
    if (spendCashPct > 0) {
      sleeveDollars = Math.min(sleeveDollars, Math.max(0, taxableBal));
    }

    // T4 ledger, year end: the year's FINAL ledger outcome —
    // the transform applied to the year's own total gains
    // (the draws' realized gains + any injected sale gain +
    // the harvested gain: the same total detail.ltcg carries)
    // against the year's carry-in. Every pricing of the year
    // routed through ledgerFields at its own trial total and
    // the kept pricing priced exactly this total, so this
    // outcome is the priced year's own residue: its
    // allowance is the allowance the year priced, and its
    // carry-out becomes the next year's carry-in. The
    // utilization reconciliation happens HERE, the one place
    // the year's final taxable income is known: the kept
    // pricing's taxable income without the allowance
    // (priced.taxableIncomeBeforeLossAllowance) caps how
    // much of the claimed allowance the carry-out gives up
    // (the Capital Loss Carryover Worksheet's limit) — the
    // claimed allowance itself, and so the year's AGI and
    // tax, are exactly as priced either way.
    // (SHOULD-1, internal review round 1 — the march's half of R1):
    // the year-end reconciliation also runs when the year's own
    // total gains are a net loss, even with no carry-in entered,
    // so a newly realized loss banks its reconciled carry-out
    // instead of dropping it. The condition belongs HERE, where
    // the final gross is known — not on the ledgerOn gate above,
    // where the year's gross does not exist yet (realizedGains
    // is assigned after settleYear runs). At a zero carry-in the
    // transform is the in-year computation term for term, so the
    // loss year's own pricing is unchanged; only its reported
    // carry-out (and the next year's carry-in) newly appear.
    const grossGains = realizedGains + injectedLtcg + gainsHarvested + harvestPaySaleGains;
    const ledFinal =
      ledgerOn || grossGains < 0
        ? applyLossLedger(
            { st: carryInSt, lt: carryInLt },
            grossGains,
            effFilingStatus,
            priced.taxableIncomeBeforeLossAllowance,
            { st: carryInWaSt, lt: carryInWaLt },
          )
        : null;
    if (ledFinal) {
      lossCarrySt = ledFinal.carryOut.st;
      lossCarryLt = ledFinal.carryOut.lt;
      // The Washington sub-state advances with the same
      // reconciliation (build v101): next year's base
      // subtracts only what remains of the attribution.
      lossCarryWaSt = ledFinal.waCarryOut.st;
      lossCarryWaLt = ledFinal.waCarryOut.lt;
    }

    // ACA credit kept for the year (priced on final ACA MAGI —
    // §36B household income, which adds back the non-taxable
    // portion of Social Security). The credit is tracked, not
    // added to balances: the household never receives it as
    // cash — it pays the NET premium, and when the plan
    // separates an embedded premium out of annualSpending the
    // settlement has already funded that net premium at the
    // settlement's own priced credit (see the premium
    // reconciliation in settleRound / settleYear); this final
    // figure, priced after any gain harvest, is the year's
    // reported credit and the one the plan score credits.
    // ENROLLMENT-PREMIUM CAP (R3-M2, engines review round 3;
    // scope widened by R3, parity re-review): when the
    // health premium term is active for an ACA-covered
    // person (healthAcaCapThisYear — including the year
    // whose applicable entered premium is explicitly $0,
    // whose retained credit is therefore $0), the retained
    // credit is capped at that gross premium — Form 8962's
    // lesser-of, the same cap the funding below applies to
    // the settlement's credit and the single-year pricer's
    // filing settlement applies to its final credit. Before
    // this cap the funding netted the capped credit while
    // this retained figure stayed the uncapped benchmark-
    // based credit, so the score (lifetime GROSS premium
    // minus this credit) invented a benefit beyond the
    // premium paid whenever the entered plan cost less than
    // the benchmark credit. The cap keys on the MARKETPLACE
    // gross alone (healthGrossAca — the entered tier amount,
    // or the benchmark fallback, against which the credit
    // can never exceed anyway), never on the Medicare part.
    // With the term inactive there is no entered enrollment
    // premium and the figure is bit-identical to before.
    let acaCreditKept = 0;
    let acaPriced = false;
    let acaResult: AcaCreditResult | null = null;
    if (acaActive && benchmark != null) {
      acaResult = acaCreditFor({
        magi: priced.acaMagi,
        householdSize,
        coverageYear: year,
        benchmarkAnnual: benchmark,
        // Build C scope, as corrected by the engine-audit
        // round-2 fix: the plan march is PROJECTED pricing —
        // a projected 2027 prices on the 2027 row, projected
        // 2028+ on the 2026 row, never the 2027 percentages
        // (see acaTableFor in taxLaw.ts).
        projected: true,
      });
      acaCreditKept = healthAcaCapThisYear
        ? Math.min(acaResult.credit, healthGrossAca)
        : acaResult.credit;
      acaPriced = true;
    }
    // NICE-A (Engine Review 6 NICEs, E6 batch): the flag reads
    // acaCreditFor's integer-cents under138Fpl, never the
    // stored 2dp pctFpl — 1¢ below 138% the stored value
    // rounds up onto 138 and the old pctFpl < 138 gate read
    // false, so neither march warning fired. Flag-only; no
    // priced figure moves.
    const acaUnder138 = acaPriced && acaResult != null && acaResult.under138Fpl;
    // ELIGIBILITY (Engine Review 6, E6-S2): the year's ACA
    // MAGI is under 100% FPL, so the $0 credit is the
    // standard §36B income test's answer (see the warning
    // below and detail.aca.eligibilityNote) — never a priced
    // $0 benefit. Recorded on the plan summary list.
    const acaBelow100Fpl =
      acaPriced && acaResult != null && acaResult.below100Fpl;
    if (acaBelow100Fpl) acaBelow100FplYears.push(year);
    // CLIFF-CAP INOPERATIVE (Engine Review C9, Build 5 NICEs
    // — W5 §3/§6): the year's cliff cap cannot defend the
    // cliff because mandatory income alone breaches it. The
    // determination is the draw-convergence block's own notion
    // (see the $0-draw settlement test there): at a $0 pre-tax
    // draw the settlement still breaches, so no draw cap can
    // land the year — and the conversion, the cap's other
    // lever, is already $0 (the shrink loop drives it there
    // whenever a breach remains). The threshold is the cliff
    // itself, not the cliff−buffer target: a year landing
    // between target and cliff keeps its credit, so the cap
    // did defend the cliff; only a year over the cliff, with
    // both levers exhausted, is inoperative. The era gate
    // already ran: yearCeilings carries the cap off in
    // post-first-step years, so those years never match.
    // Read off the final priced MAGI (the row's own figure),
    // with the cap code's half-cent tolerance.
    if (
      yearCeilings?.acaCliffCap === true &&
      acaCliffDollars != null &&
      priced.acaMagi > acaCliffDollars + 0.005 &&
      conversion <= 0 &&
      extraDraw <= 0
    ) {
      cliffCapInoperativeYears.push(year);
    }
    // EARLY-WITHDRAWAL UNKNOWN (Engine Review C9, Build 1):
    // the kept settlement's flag, read off the settlement
    // exactly like the ACA flag above — the year row and the
    // plan summary list carry the same figure.
    const earlyWithdrawalEligibilityUnknown =
      settled.earlyWithdrawalEligibilityUnknown === true;
    if (earlyWithdrawalEligibilityUnknown)
      earlyWithdrawalUnknownYears.push(year);
    // ROTH BASIS UNKNOWN (Engine Review C9, Build 2 — W3):
    // the year's flag — the settlement's plus the harvest's
    // own legs — read off the year-level accumulator exactly
    // like the flag above. The year row and the plan summary
    // list carry the same figure.
    if (rothBasisUnknownYear) rothBasisUnknownYears.push(year);

    // HEALTH PREMIUM TERM (build v208): the year's funded
    // health premium, read off the KEPT settlement exactly
    // as the funding ledger's need was funded — the Medicare
    // base premium in full plus the marketplace gross less
    // the settlement's own created credit (capped at the
    // gross), charged in a retired year, whatever its
    // non-health spending (ChatGPT SHOULD-6).
    // The reported acaCreditKept above (priced after any
    // gain harvest) can differ from the settlement's credit
    // by the harvest's credit effect alone — the same
    // documented gap the v135 reconciliation carries. Both
    // figures are capped at the same marketplace gross
    // (R3-M2), so the gap is the harvest effect alone, never
    // the enrollment cap.
    const healthPremiumNetYear =
      healthActive && retiredYear
        ? r2(
            healthMedicarePremium +
              (healthAcaThisYear
                ? Math.max(
                    0,
                    healthGrossAca -
                      Math.min(settled.createdFbCredit, healthGrossAca),
                  )
                : 0),
          )
        : 0;
    const healthPremiumGrossYear =
      healthActive && retiredYear ? healthGrossYear : 0;

    // YEAR FUNDING assembly (display only — see RothYearFunding
    // for the definitions): attribute the settled year's needs
    // to its funding flows under the stated waterfall, from the
    // settlement's own captured amounts.
    const funding: RothYearFunding = ((): RothYearFunding => {
      const spendNeedY = settled.spendNeed;
      /* Cash in counts tax-exempt interest (see the
         settlement's cashIn above): it is cash the household
         receives and spends, so it is a funding source here
         too — its own row, not folded into other income,
         because it is not ordinary income. The attribution
         below takes it after the RMD and before other
         ordinary income. */
      const cashInY =
        rmd +
        ssBenefits +
        inputs.otherOrdinaryAnnual +
        inputs.taxExemptInterestAnnual;
      const incomeAppliedY =
        Math.min(cashInY, spendNeedY) + settled.taxFromCash;
      let incLeft = incomeAppliedY;
      const takeIncome = (gross: number): number => {
        const take = gross < 0 ? gross : Math.min(gross, Math.max(0, incLeft));
        incLeft -= take;
        return take;
      };
      const ssApplied = takeIncome(ssBenefits);
      const rmdApplied = takeIncome(rmd);
      const taxExemptApplied = takeIncome(inputs.taxExemptInterestAnnual);
      const otherApplied = incomeAppliedY - ssApplied - rmdApplied - taxExemptApplied;
      // The year's yield (interest + dividends) is REINVESTED —
      // it adds to the taxable basis and stays in the balance,
      // so it is NOT cash funding for this year's needs and
      // must not appear as a funding source. Presenting it as
      // funding and offsetting the draws against it (the old
      // cut() that used to follow) understated the amounts
      // actually debited: the settlement debited the full
      // pre-tax draw while the funding row showed it net of
      // the yield. The draws below report the settled amounts
      // exactly, and the yield rows are $0 — the yield is
      // still priced as income and shown in the year's detail
      // and income stack, just not as funding. With the yield
      // out, the sources sum to the needs exactly as before.
      const interestApplied = 0;
      const dividendApplied = 0;
      const pretaxDrawY =
        settled.extraDraw + settled.fundTaxPretax + fundHarvestTaxPretax;
      const taxableSpendY = settled.fundSpendTaxable;
      const taxableTaxY = settled.fundTaxTaxable + fundHarvestTaxTaxable;
      const rothDrawY =
        settled.fundSpendRoth + settled.fundTaxRoth + fundHarvestTaxRoth;
      // HSA (Engine Review C9, Build 4 — W2-D1): the HSA
      // amount applied to the tax bill — the last-resort
      // leg. The harvest has no HSA leg (see legsFor), so
      // the settlement's figure is the year's whole HSA tax
      // debit.
      const hsaDrawY = settled.fundTaxHsa;
      return {
        spending: r2(spendNeedY - healthPremiumNetYear),
        federalTax: r2(federalTax + penalty),
        stateTax: r2(stateTax),
        irmaa: r2(irmaaPaid),
        healthPremium: r2(healthPremiumNetYear),
        ss: r2(ssApplied),
        rmd: r2(rmdApplied),
        otherIncome: r2(otherApplied),
        taxExempt: r2(taxExemptApplied),
        interestYield: r2(interestApplied),
        dividendYield: r2(dividendApplied),
        pretaxDraw: r2(pretaxDrawY),
        taxableSoldForSpending: r2(taxableSpendY),
        taxableSoldForTax: r2(taxableTaxY),
        cashSpend: r2(settled.cashSpend),
        rothDraw: r2(rothDrawY),
        hsaDraw: r2(hsaDrawY),
        salarySurplus: 0,
        conversion: r2(conversion),
        harvestSold: r2(gainsHarvested),
        spendShortfall: r2(settled.spendDeficit),
        unpaidTax: r2(unpaidTaxYear),
      };
    })();

    // Effective marginal rate on the conversion: re-price the
    // final year at conversion + $100.
    let effectiveMarginalPct: number | null = null;
    if (conversion > 0) {
      const plus = priceWith(realizedGains, extraDraw + feedbackPretax + rothEarningsIncome + feedbackHsa, conversion + 100);
      effectiveMarginalPct = r2(
        plus.federalTax + plus.stateTax - (federalTax + stateTax),
      );
    }

    // Record this priced year in the IRMAA lookback record
    // with the status it was priced under (Build E), so the
    // premium year two years later grades it on its own
    // table. This write also covers the pre-retirement
    // (work) years the march itself prices.
    lookbackByYear.set(year, {
      year,
      magi: priced.magi,
      filingStatus: effFilingStatus,
    });

    // Grow every bucket at the plan's blended real return — or,
    // when a return series is supplied, at that year's series
    // return (see the parameter note on simulateRothPlan).
    const seriesPct = returnSeriesPct?.[year - inputs.startYear];
    const yearGrowth =
      seriesPct != null ? Math.max(0, 1 + seriesPct / 100) : growth;
    // Flexible spending: record the return APPLIED for the
    // year just settled — the UNFLOORED series value when a
    // series supplied one, else the plan's expected return —
    // as the next year's trigger.
    priorYearReturnPct = seriesPct != null ? seriesPct : inputs.expectedReturnPct;
    pretaxP = Math.max(0, pretaxBalP) * yearGrowth;
    pretaxS = Math.max(0, pretaxBalS) * yearGrowth;
    // RULE-OF-55 (C9 Build 1): the eligible dollars grow at the
    // same rate as the pool they sit in — an eligible share of
    // a growing pool grows with it. null stays null.
    eligP = eligEndP == null ? null : Math.max(0, eligEndP) * yearGrowth;
    eligS = eligEndS == null ? null : Math.max(0, eligEndS) * yearGrowth;
    const pretax = pretaxP + pretaxS;
    // ROTH LEDGERS (Engine Review C9, Build 2 — W3): the
    // ledgers grow with the pool — each account's balance
    // grows at the year's rate while its contributions and
    // lots stand (basis dollars do not grow, exactly like
    // the taxable basis below), so the growth accrues to the
    // residual earnings automatically. The household total
    // is the grown ledgers' sum — identical to the scalar
    // growth to float dust, and r2 rounds the row to cents.
    const growRothAccount = (led: RothAccountLedger) => {
      led.balance = Math.max(0, led.balance) * yearGrowth;
      // Backstop (C9 Build 2 fix 3): a −100% return zeroes
      // the balance while basis stands — clear the
      // composition that no longer has dollars behind it
      // (see clearEmptyRothAccountLedger). A no-op on every
      // positive balance, so ordinary growth is untouched.
      clearEmptyRothAccountLedger(led);
    };
    growRothAccount(rothLedP.ira);
    growRothAccount(rothLedP.employer);
    growRothAccount(rothLedS.ira);
    growRothAccount(rothLedS.employer);
    roth =
      rothLedP.ira.balance +
      rothLedP.employer.balance +
      rothLedS.ira.balance +
      rothLedS.employer.balance;
    taxable = Math.max(0, taxableBal) * yearGrowth;
    hsa = Math.max(0, hsa) * yearGrowth;
    // Basis dollars do NOT grow with the balance — and they do
    // NOT shrink with it either. On a drift run, a
    // negative-return year (a varied return series) can shrink
    // the balance below the basis; the basis survives the
    // decline untouched, because basis is dollars paid, not a
    // share of the balance — clamping it to the balance would
    // destroy paid basis and invent a gain when the balance
    // recovers. The basis ratio (basis ÷ balance) rises past
    // 1 while underwater, so the next year's draws price a
    // loss (drawGainRate goes negative), which is the true
    // economics. With basis tiers every tier's balance grows
    // at the same rate and every tier's basis stands, so a
    // tier can be underwater too. The only floor is $0: a
    // basis never goes negative.
    if (driftOn) {
      if (tiersActive && tierState) {
        for (const t of tierState) {
          t.bal = Math.max(0, t.bal) * yearGrowth;
          t.basis = Math.max(0, t.basis);
        }
        // Reconcile the grown ledger to the grown balance, so
        // the invariant the commit established (tier balances
        // sum to the balance) survives growth bit-for-bit
        // rather than by float approximation. The reconciler
        // floors each tier's basis at $0; it never caps a
        // basis at its tier's balance.
        clampTierLedgerToBalance(tierState, taxable);
        taxableBasisDollars = tierState.reduce((s, t) => s + t.basis, 0);
      } else {
        taxableBasisDollars = Math.max(0, taxableBasisDollars);
      }
    }
    // The sleeve does NOT grow with the balance (it is a fixed
    // dollar sub-ledger — the fixtures' year-1/2/partial-year
    // amounts sum to the starting sleeve exactly); growth only
    // ever clamps it to the balance it describes, and in tiers
    // mode it re-reads the cash tier's grown balance (growth
    // and the ledger clamp above already moved that tier).
    if (spendCashPct > 0) {
      sleeveDollars =
        tierState != null && cashTierIndex >= 0
          ? Math.max(0, tierAt(tierState, cashTierIndex).bal)
          : Math.min(sleeveDollars, Math.max(0, taxable));
    }

    const warnings: RothYearWarning[] = [];
    if (!leanDetail) {
      // LOOKBACK MISSING (Engine Review 6, E6-S1): someone is
      // on Medicare this year and no MAGI + filing status is
      // recorded for the lookback year, so the $0 surcharge
      // the row shows is UNKNOWN — never present it as a
      // computed $0. The warning names the missing year and
      // what would price it; the plan summary carries the
      // full missing-years list.
      if (!irmaaSurchargeKnown) {
        warnings.push({
          kind: "irmaa",
          text: `IRMAA for ${year} is not priced — no MAGI on record for ${year - 2} (the two-year lookback year), so the $0 surcharge shown is unknown, not a computed $0. Supply that year's MAGI and filing status to price it; the plan's lifetime IRMAA and net cost exclude this unknown amount.`,
        });
      }
      // IRMAA cliff pill: only MAGI from age 63 onward can ever set
      // a premium (the surcharge lands at 65+, two years later), so
      // the pill never fires for younger conversion years.
      if (priced.irmaaTier > 0 && priceAgePrimary >= 63) {
        const law = lawForYear(year);
        // The floor the household just crossed is the previous
        // tier's ceiling — measured with the SAME deflated value
        // irmaaTierFor uses (only the top tier's floor deflates;
        // tiers 1–4 stay at their raw law-row values in both
        // places, via irmaaTierUpTo).
        const floor =
          priced.irmaaTier - 1 < law.irmaaTiers.length
            ? irmaaTierUpTo(
                priced.irmaaTier - 1,
                effFilingStatus,
                law,
                year,
                inputs.inflationPct,
              ) + 1
            : 0;
        const perPersonAnnual = irmaaAnnualPerPerson(priced.irmaaTier, law);
        if (priced.magi - floor <= 2500) {
          const bothOnMedicareAtPremium =
            !isSurvivorYear &&
            age + 2 >= 65 && spouseAge != null && spouseAge + 2 >= spouseAcaEndAge;
          const framing = bothOnMedicareAtPremium
            ? `≈${fmtDollars(perPersonAnnual)}/yr for each person on Medicare — ≈${fmtDollars(r2(perPersonAnnual * 2))}/yr for the household`
            : `≈${fmtDollars(perPersonAnnual)}/yr for each person on Medicare`;
          warnings.push({
            kind: "irmaa",
            text: `Just over the IRMAA Tier ${priced.irmaaTier} line — MAGI ${fmtDollars(priced.magi)} sets Tier ${priced.irmaaTier} premiums two years later (${framing}).`,
          });
        }
      }
      if (acaActive && acaPriced && acaResult) {
        if (acaResult.overCliff) {
          warnings.push({
            kind: "aca",
            text: `Over the ACA cliff — ACA MAGI ${fmtDollars(priced.acaMagi)} is past 400% FPL (${fmtDollars(acaResult.cliff)}), so the whole year's premium credit is $0 and any advance credit is repayable in full.`,
          });
        } else if (acaResult.cliff - priced.acaMagi <= 2500 && acaResult.cliff >= priced.acaMagi) {
          warnings.push({
            kind: "aca",
            text: `Close to the ACA cliff — ACA MAGI ${fmtDollars(priced.acaMagi)} vs the 400% FPL line at ${fmtDollars(acaResult.cliff)}; $1 over loses the whole year's credit.`,
          });
        }
        if (acaBelow100Fpl) {
          // ELIGIBILITY (Engine Review 6, E6-S2): under 100%
          // FPL the $0 credit is the standard §36B income
          // test's answer — the <138% wording below would
          // wrongly imply a credit is shown, so this branch
          // replaces it for the below-100% year (the
          // acaUnder138 flag still reads true on the row).
          // E6 NICEs fix — DISPLAY: both warning texts below
          // floor the percentage from ACA MAGI / poverty line
          // instead of rounding the stored 2dp pctFpl, so 1¢
          // below 100% (or 138%) never displays the edge
          // value; pricing is untouched (edges classify in
          // integer cents).
          warnings.push({
            kind: "aca",
            text: `Priced at ${acaResult.fpl > 0 ? Math.floor((priced.acaMagi / acaResult.fpl) * 100 + 1e-9) : 0}% of the poverty line — under 100% FPL, so the premium credit is $0 under the standard §36B income test. ${acaResult.eligibilityNote ?? ""}`,
          });
        } else if (acaUnder138) {
          warnings.push({
            kind: "aca",
            text: `Priced at ${acaResult.fpl > 0 ? Math.floor((priced.acaMagi / acaResult.fpl) * 100 + 1e-9) : 0}% of the poverty line — under 138% FPL, at that income coverage routes to Medicaid rather than a marketplace plan in most states, so the credit shown for this year is flagged rather than a marketplace result.`,
          });
        }
      }
      if (
        effectiveMarginalPct != null &&
        effectiveMarginalPct > priced.marginalBracketPct + 0.5
      ) {
        // Blame Social Security only when benefits are actually
        // phasing into taxable income; an elevated effective rate
        // can also come from the state rate or 0%-gains
        // displacement, which get the generic wording.
        const ssPhasingIn =
          ssBenefits > 0 && priced.ssTaxable < 0.85 * ssBenefits - 0.01;
        if (ssPhasingIn) {
          warnings.push({
            kind: "torpedo",
            text: `Social Security torpedo zone — this year's conversion is really taxed at ${effectiveMarginalPct.toFixed(1)}%, not the ${priced.marginalBracketPct}% bracket rate, because each converted dollar also pulls Social Security into taxable income.`,
          });
        } else {
          warnings.push({
            kind: "torpedo",
            text: `Effective rate above the bracket rate — the next $100 of conversion in this year would be taxed at ${effectiveMarginalPct.toFixed(1)}%, not the ${priced.marginalBracketPct}% bracket rate (causes other than Social Security phase-in: this year's income straddling the top of the bracket, state tax, capital-gains displacement, or a deduction phase-out).`,
          });
        }
      }
      // College-years watch-out. Two gates, both household-
      // generic: (1) the household's own college window — a
      // conversion in tax year Y feeds the FAFSA for academic
      // year Y+2 (prior-prior year), so the warning fires only
      // when both fall-year fields are set and from ≤ Y+2 ≤
      // through; either field blank means no college window and
      // it never fires. (2) Need-based aid being arithmetically
      // reachable: the FAFSA/SAI formula assesses parent assets
      // at up to 5.64% per year, so when 5.64% of the plan's
      // reportable assets alone reaches a full public-university
      // cost of attendance ($40,000), need-based aid cannot reach
      // the household even at $0 income and the warning is
      // silently absent. Unknown assets (field absent or null)
      // never suppress.
      if (
        conversion > 0 &&
        inputs.collegeFallFromYear != null &&
        inputs.collegeFallThroughYear != null &&
        inputs.collegeFallFromYear <= year + 2 &&
        year + 2 <= inputs.collegeFallThroughYear &&
        (inputs.fafsaReportableAssets == null ||
          FAFSA_PARENT_ASSET_RATE * inputs.fafsaReportableAssets <
            FAFSA_PUBLIC_COA_BENCHMARK)
      ) {
        warnings.push({
          kind: "college",
          text: "College years: conversion income in this year counts as FAFSA income (prior-prior year) during a child's college years.",
        });
      }
    }

    lifetimeFederalTax += federalTax;
    lifetimeStateTax += stateTax;
    lifetimePenalty += penalty;
    lifetimeIrmaa += irmaaPaid;
    lifetimeAcaKept += acaCreditKept;
    lifetimeHealthPremiumGross += healthPremiumGrossYear;
    lifetimeHealthPremiumNet += healthPremiumNetYear;
    lifetimeEducationRefundable += priced.educationRefundable;
    // EDUCATION REFUND DEPOSIT (Build D): this year's
    // refundable credit is next year's deposit (the start-of-
    // year deposit at the top of the loop) — EXCEPT in the
    // plan's final year, where no following year exists
    // inside the plan: there it is added to the ending
    // taxable balance directly, after growth, as the
    // undeposited dollars themselves (the return is filed
    // after the plan ends), so the year's row, the plan's
    // endingTaxable, and the ending wealth all carry it and
    // the score and the balances agree in every case.
    if (priced.educationRefundable > 0) {
      if (age >= inputs.endAgePrimary) {
        taxable += priced.educationRefundable;
      } else {
        pendingEduRefund = priced.educationRefundable;
      }
    }
    lifetimeAmt += priced.amtOwed;
    lifetimeSsCollected += ssBenefits;
    lifetimeUnpaidTax += unpaidTaxYear;

    // "Show the math" detail for this row — assembled entirely
    // from this year's own engine variables and the settled
    // priced result; nothing here feeds any total.
    const fillCaps: RothFillCap[] = [];
    let fillBoundLabel: string | null = null;
    if (yearCeilings && !leanDetail) {
      const lawY = lawForYear(year);
      const fsY = effFilingStatus;
      const nextPriced =
        conversion > 0 ? priceWith(realizedGains, extraDraw + feedbackPretax + rothEarningsIncome + feedbackHsa, conversion + 100) : null;
      const addCap = (
        kind: RothFillCap["kind"],
        label: string,
        cap: number,
        actual: number,
        nextActual: number | null,
      ) => {
        if (!Number.isFinite(cap)) return;
        const bound =
          actual <= cap + 0.005 && nextActual != null && nextActual > cap + 0.005;
        fillCaps.push({
          kind,
          label,
          cap: r2(cap),
          actual: r2(actual),
          room: r2(cap - actual),
          bound,
        });
        if (bound && fillBoundLabel == null) fillBoundLabel = label;
      };
      if (preserveFloor > 0) {
        // The reserve is a FLOOR, not a ceiling: `actual` is
        // the post-conversion combined pre-tax balance and
        // `room` is how far that balance sits above the floor.
        // Bound when this year's conversion reached the floor —
        // the next $100 step would have crossed it. Added
        // first so its label names the fill when it binds.
        const postConversion = pretaxAfterRmd - additional;
        const bound =
          additional > 0 && postConversion - preserveFloor < 100 - 0.005;
        fillCaps.push({
          kind: "preserve",
          label: `Pre-tax reserve — ${fmtDollars(preserveFloor)} never converted`,
          cap: r2(preserveFloor),
          actual: r2(postConversion),
          room: r2(postConversion - preserveFloor),
          bound,
        });
        if (bound && fillBoundLabel == null) {
          fillBoundLabel = "Pre-tax reserve floor";
        }
      }
      if (yearCeilings.bracketTopPct != null) {
        const idx = lawY.rates.indexOf(yearCeilings.bracketTopPct);
        if (idx >= 0) {
          addCap(
            "bracket",
            `Top of the ${yearCeilings.bracketTopPct}% bracket`,
            lawY.brackets[fsY][idx] ?? Infinity,
            priced.taxableIncome,
            nextPriced?.taxableIncome ?? null,
          );
        }
      }
      if (yearCeilings.ltcgZeroCap) {
        addCap(
          "ltcgZero",
          "Top of the 0% capital-gains space",
          lawY.ltcgZeroTop[fsY],
          priced.taxableIncome,
          nextPriced?.taxableIncome ?? null,
        );
      }
      if (yearCeilings.irmaaTierCap != null) {
        addCap(
          "irmaa",
          `IRMAA Tier ${yearCeilings.irmaaTierCap} ceiling`,
          irmaaTierUpTo(yearCeilings.irmaaTierCap, fsY, lawY, year, inputs.inflationPct),
          priced.magi,
          nextPriced?.magi ?? null,
        );
      }
      if (yearCeilings.magiCap != null) {
        addCap(
          "magi",
          `MAGI cap ${fmtDollars(yearCeilings.magiCap)}`,
          yearCeilings.magiCap,
          priced.magi,
          nextPriced?.magi ?? null,
        );
      }
      if (yearCeilings.acaCliffCap && acaCliffDollars != null) {
        // The cap the year's fill actually bound against is
        // the buffered target when a safety buffer is set; the
        // label names it so the record never shows the raw
        // cliff as the binding line for a buffered year.
        const cliffBuffer = Math.max(0, yearCeilings.acaCliffBuffer ?? 0);
        addCap(
          "acaCliff",
          cliffBuffer > 0
            ? `ACA cliff (400% of the poverty line, on ACA MAGI) less the ${fmtDollars(cliffBuffer)} safety buffer`
            : "ACA cliff (400% of the poverty line, on ACA MAGI)",
          acaTargetDollars ?? acaCliffDollars,
          priced.acaMagi,
          nextPriced?.acaMagi ?? null,
        );
      }
      if (fillBoundLabel == null && additional > 0) {
        if (additional >= pretaxAfterRmd - 0.005) {
          fillBoundLabel = "Pre-tax balance exhausted";
        } else if (guardrailTargetPct != null && nextPriced != null) {
          const stepRate =
            nextPriced.federalTax + nextPriced.stateTax - (federalTax + stateTax);
          if (stepRate > guardrailTargetPct + 0.005) {
            fillBoundLabel = `Marginal-rate guardrail (${guardrailTargetPct}%)`;
          }
        }
      }
    } else if (!leanDetail && additional > 0 && additional >= pretaxAfterRmd - 0.005) {
      fillBoundLabel = "Pre-tax balance exhausted";
    }
    let fillOutcome: RothYearDetail["fill"]["outcome"];
    if (additional > 0) {
      fillOutcome = "converted";
    } else if (!inWindow) {
      fillOutcome = "outside-window";
    } else if (!strategy.ceilings) {
      fillOutcome = "no-ceilings";
    } else if (bunchZero) {
      fillOutcome = "bunching-off-year";
    } else if (eraZeroFill) {
      fillOutcome = "era-cliff-off";
    } else if (pretaxAfterRmd <= 0) {
      fillOutcome = "pretax-empty";
    } else if (already > 0) {
      fillOutcome = "already-converted-only";
    } else if (preserveFloor > 0 && preserveRoom <= 0) {
      fillOutcome = "reserve-floor";
    } else if (
      yearCeilings?.acaCliffCap &&
      acaCliffDollars == null &&
      yearCeilings.bracketTopPct == null &&
      yearCeilings.irmaaTierCap == null &&
      !yearCeilings.ltcgZeroCap &&
      yearCeilings.magiCap == null
    ) {
      fillOutcome = "aca-inactive-only-ceiling";
    } else {
      fillOutcome = "no-room-under-ceilings";
    }
    const detail: RothYearDetail = {
      priorPretaxBalance: r2(priorPretaxBalance),
      rmdDivisor,
      rmdTable,
      priorPretaxPrimary: r2(priorP),
      priorPretaxSpouse: r2(priorS),
      rmdPrimary: r2(rmdP),
      rmdSpouse: r2(rmdS),
      rmdDivisorPrimary: divisorP,
      rmdDivisorSpouse: divisorS,
      rmdTablePrimary: tableP,
      rmdTableSpouse: tableS,
      // First-RMD deferral (Engine Review 5, E5-S2): the amount
      // deferred THIS year and the amount deferred from a prior
      // year — or carried in from the work-years roll — PAID
      // this year (part of rmdPrimary / rmdSpouse above, named
      // here so the two-RMD year is readable). All four are $0
      // on a plan with no deferral.
      rmdDeferredPrimary: r2(rmdDeferredP),
      rmdDeferredSpouse: r2(rmdDeferredS),
      rmdDeferredPaidPrimary: r2(rmdDeferredPaidP),
      rmdDeferredPaidSpouse: r2(rmdDeferredPaidS),
      // Survivor Social Security mode (Engine Review 5, E5-S1):
      // null in every year that is not a survivor year (the
      // death year included — it prices both benefits as
      // entered); "simplified" / "enhanced" in a survivor year,
      // with the opted-in claiming age echoed beside it.
      survivorSsMode: isSurvivorYear
        ? survivorEnhanced
          ? "enhanced"
          : "simplified"
        : null,
      survivorClaimAge: isSurvivorYear ? survivorClaimAgeInput : null,
      filingStatus: effFilingStatus,
      isDeathYear,
      isSurvivorYear,
      otherOrdinary: r2(inputs.otherOrdinaryAnnual),
      // The year's total priced pre-tax draw: the spending
      // draw plus the pre-tax debits that paid the tax bill
      // (settlement feedback) — the amount the priced AGI
      // actually carries, so the detail's income pieces sum
      // to AGI. The two components ride beside it (audit
      // S-10): pretaxSpendingDraw is the spending draw alone
      // (what runRothCompare's pretaxOutByChoiceCents counts,
      // beside the conversion) and pretaxTaxDebit is the
      // tax-bill debit alone (what runRothFunding's
      // pretaxDrawCents adds to the spending draw).
      extraPreTaxDraw: r2(extraDraw + feedbackPretax),
      pretaxSpendingDraw: r2(extraDraw),
      pretaxTaxDebit: r2(feedbackPretax),
      // HSA TAX DEBIT (Engine Review C9, Build 4 — W2-D1):
      // the HSA debits that paid the tax bill — the
      // settlement feedback, the amount the priced AGI
      // carries from the HSA. $0 unless the earlier debit
      // legs ran out.
      hsaTaxDebit: r2(feedbackHsa),
      // ROTH EARNINGS INCOME (Engine Review C9, Build 2 —
      // W3): the non-qualified earnings portion of the year's
      // Roth draws — the settlement's spending-draw earnings
      // plus its tax-debit-leg feedback plus the harvest's
      // tax-payment legs' earnings — priced as ordinary
      // income, already inside the year's AGI / MAGI / ACA
      // MAGI. The detail's income pieces sum to AGI as
      // extraPreTaxDraw + rothEarningsIncome + hsaTaxDebit +
      // the other ordinary lines (interest, dividends, RMD,
      // conversion, SS taxable, gains).
      rothEarningsIncome: r2(rothEarningsIncome),
      // Total gains priced this year: the draws' realized gains
      // plus any injected counterfactual sale gain plus the
      // harvested gain plus the gain the harvest's own
      // tax-payment sale realized (Engine Review C3, C3-V1 —
      // priced income of the year, like the harvested gain).
      // With the two yield lines below, the detail's income
      // pieces still sum exactly to AGI.
      ltcg: r2(realizedGains + injectedLtcg + gainsHarvested + harvestPaySaleGains),
      // The priced netting of that same gross total (P-S9;
      // see the RothYearDetail note): the year-end ledger's
      // net result when a carryforward entered — the
      // transform every pricing of the year routed through —
      // and the gross total itself when none did (the
      // transform is the identity there). The priced
      // allowance likewise: the ledger's when it ran, else
      // the no-carry-in branch of the same transform,
      // min(cap, −gross) on a loss year and $0 otherwise —
      // the figure priceYear subtracted in the year's AGI
      // either way.
      ltcgNet: ledFinal
        ? ledFinal.netResult
        : r2(realizedGains + injectedLtcg + gainsHarvested + harvestPaySaleGains),
      capitalLossAllowance: ledFinal
        ? ledFinal.allowance
        : Math.min(
            capitalLossAllowanceCap(effFilingStatus),
            Math.max(
              0,
              -(realizedGains + injectedLtcg + gainsHarvested + harvestPaySaleGains),
            ),
          ),
      dividendIncome: r2(dividendIncome),
      interestIncome: r2(interestIncome),
      qualifiedDividends: qualifiedDividendIncome,
      cashSpend: r2(settled.cashSpend),
      cashSleeveEnd: r2(spendCashPct > 0 ? sleeveDollars : 0),
      spendingBase: r2(spendNeedBase),
      flexCut: r2(spendNeedBase - spendNeedYear),
      // ACA premium reconciliation (see the RothYearDetail
      // note): the embedded premium the plan separates out,
      // the year's actual net premium at the KEPT settlement's
      // assumed credit (at the fixed point, the credit the
      // year priced), and their signed difference — the
      // adjustment the year's funded spending carried.
      acaPremiumEmbedded: premiumReconcile
        ? r2(premiumEmbeddedDollars)
        : 0,
      acaPremiumNet: premiumReconcile
        ? r2(
            Math.max(
              0,
              benchmark - settled.feedbackCredit,
            ),
          )
        : 0,
      acaPremiumAdjustment: premiumReconcile
        ? r2(
            Math.max(0, benchmark - settled.feedbackCredit) -
              premiumEmbeddedDollars,
          )
        : 0,
      gainsHarvested: r2(gainsHarvested),
      taxableBasisDollars: r2(taxableBasisDollars),
      tiersEnd: tierState != null
        ? tierState
            .filter((t) => !(t.bal <= 0 && t.basis <= 0))
            .map((t) => ({ bal: t.bal, basis: t.basis, cash: t.cash === true }))
        : null,
      // Year-end Roth split, from the grown ledgers (see the
      // RothYearDetail note): the re-anchor resumes from
      // these, not from the plan's opening split.
      rothIraEnd: rothLedP.ira.balance + rothLedS.ira.balance,
      rothEmployerEnd: rothLedP.employer.balance + rothLedS.employer.balance,
      rothIraEndSpouse: rothLedS.ira.balance,
      rothEmployerEndSpouse: rothLedS.employer.balance,
      // Year-end per-account contribution basis, from the
      // grown ledgers (see the RothYearDetail note): the
      // re-anchor resumes from these, not from a re-split
      // of the remaining total.
      rothContribIraEnd: rothLedP.ira.contributions,
      rothContribEmployerEnd: rothLedP.employer.contributions,
      rothContribIraEndSpouse: rothLedS.ira.contributions,
      rothContribEmployerEndSpouse: rothLedS.employer.contributions,
      // Appended conversion lot, from the kept settlement
      // (see the RothYearDetail note): the amount that
      // actually reached each owner's IRA ledger this year.
      rothConversionLotP: settled.appendedLotAmtP ?? 0,
      rothConversionLotS: settled.appendedLotAmtS ?? 0,
      // Year-end conversion lots, from the grown ledgers (see
      // the RothYearDetail note): the re-anchor resumes from
      // these, not from the advance's append-then-debit model.
      rothLotsEndP: rothLedP.ira.lots.map((l) => ({
        year: l.year,
        taxableAmount: l.taxable,
        nontaxableAmount: l.nontaxable,
      })),
      rothLotsEndS: rothLedS.ira.lots.map((l) => ({
        year: l.year,
        taxableAmount: l.taxable,
        nontaxableAmount: l.nontaxable,
      })),
      drawGains: r2(realizedGains),
      waGains: priced.waGains,
      waStandardDeduction: priced.waStandardDeduction,
      waTaxableGains: priced.waTaxableGains,
      itemizedDeduction: priced.itemizedDeduction,
      itemizedSaltAllowed: priced.itemizedSaltAllowed,
      deductionTaken: priced.deductionTaken,
      itemizedCharitableAllowed: priced.itemizedCharitableAllowed,
      section68Reduction: priced.section68Reduction,
      nonItemizerCharitableDeduction: priced.nonItemizerCharitableDeduction,
      educationAotc: priced.educationAotc,
      educationLlc: priced.educationLlc,
      educationChoice: priced.educationChoice,
      educationNonrefundable: priced.educationNonrefundable,
      educationRefundable: priced.educationRefundable,
      amti: priced.amti,
      amtExemption: priced.amtExemption,
      amtTentativeTax: priced.amtTentativeTax,
      amtOwed: priced.amtOwed,
      lossCarryInSt: r2(carryInSt),
      lossCarryInLt: r2(carryInLt),
      lossAbsorbed: ledFinal ? ledFinal.absorbedByGains : 0,
      lossWaAbsorbed: ledFinal ? ledFinal.waAbsorbedByGains : 0,
      lossAllowance: ledFinal ? ledFinal.allowance : 0,
      lossCarryOutSt: ledFinal ? ledFinal.carryOut.st : 0,
      lossCarryOutLt: ledFinal ? ledFinal.carryOut.lt : 0,
      lossCarryInWaSt: r2(carryInWaSt),
      lossCarryInWaLt: r2(carryInWaLt),
      lossCarryOutWaSt: ledFinal ? ledFinal.waCarryOut.st : 0,
      lossCarryOutWaLt: ledFinal ? ledFinal.waCarryOut.lt : 0,
      taxExemptInterest: r2(inputs.taxExemptInterestAnnual),
      provisionalIncome: priced.provisionalIncome,
      ssTaxable: priced.ssTaxable,
      agi: priced.agi,
      baseStandardDeduction: priced.baseStandardDeduction,
      age65AddonTotal: priced.age65AddonTotal,
      count65: priced.count65,
      standardDeduction: priced.standardDeduction,
      seniorDeduction: priced.seniorDeduction,
      deductions: priced.deductions,
      ordinaryTaxableIncome: priced.ordinaryTaxableIncome,
      gainsInTaxableIncome: priced.gainsInTaxableIncome,
      bracketLayers: priced.bracketLayers,
      gainsAt0: priced.gainsAt0,
      gainsAt15: priced.gainsAt15,
      gainsAt20: priced.gainsAt20,
      ordinaryTax: priced.ordinaryTax,
      ltcgTax: priced.ltcgTax,
      niit: priced.niit,
      stateTax: r2(stateTax),
      lawProvenance: priced.lawProvenance,
      stateTaxProvenance: priced.stateTaxProvenance,
      fill: {
        inWindow,
        windowStartAge: inputs.windowStartAge,
        windowStopAge: inputs.windowStopAge,
        outcome: fillOutcome,
        boundLabel: fillBoundLabel,
        caps: fillCaps,
      },
      irmaa: {
        tierSet: priced.irmaaTier,
        premiumYear: year + 2,
        paidTier: irmaaPaidTier,
        paidSourceYear: irmaaPaidTier != null ? year - 2 : null,
        paidSourceMagi:
          irmaaPaidTier != null && lookbackEntry != null ? r2(lookbackEntry.magi) : null,
        paidSourceFilingStatus:
          irmaaPaidTier != null && lookbackEntry != null
            ? lookbackEntry.filingStatus
            : null,
        personsOnMedicare,
        lookbackYear: year - 2,
        lookbackAvailable: lookbackEntry != null,
        surchargeKnown: irmaaSurchargeKnown,
      },
      aca: {
        active: acaActive,
        priced: acaPriced,
        householdSize,
        benchmark,
        fpl: acaResult ? acaResult.fpl : acaCliffDollars != null ? r2(acaCliffDollars / 4) : null,
        cliff: acaResult ? acaResult.cliff : acaCliffDollars,
        pctFpl: acaResult ? acaResult.pctFpl : null,
        applicablePct: acaResult ? acaResult.applicablePct : null,
        overCliff: acaResult ? acaResult.overCliff : false,
        below100Fpl: acaBelow100Fpl,
        eligibilityNote: acaResult ? acaResult.eligibilityNote : null,
      },
    };

    years.push({
      year,
      agePrimary: age,
      ageSpouse: spouseAge,
      conversion: r2(conversion),
      conversionAlready: r2(already),
      gainsHarvested: r2(gainsHarvested),
      rmd: r2(rmd),
      ssBenefits: r2(ssBenefits),
      ssPctTaxed:
        ssBenefits > 0 ? r2((priced.ssTaxable / ssBenefits) * 100) : 0,
      agi: priced.agi,
      magi: priced.magi,
      acaMagi: priced.acaMagi,
      taxableIncome: priced.taxableIncome,
      acaActive,
      bracketPct: priced.marginalBracketPct,
      federalTax: r2(federalTax),
      stateTax: r2(stateTax),
      penalty: r2(penalty),
      educationRefundable: priced.educationRefundable,
      amtOwed: priced.amtOwed,
      effectiveMarginalPct,
      irmaaTierSet: priced.irmaaTier,
      irmaaPaid: r2(irmaaPaid),
      irmaaSurchargeKnown,
      acaCreditKept: r2(acaCreditKept),
      acaPriced,
      acaUnder138,
      acaBelow100Fpl,
      earlyWithdrawalEligibilityUnknown,
      // ROTH BASIS UNKNOWN (Engine Review C9, Build 2 — W3):
      // the year's flag (settlement + harvest legs) and the
      // Roth earnings income the year's priced AGI carries.
      rothBasisUnknown: rothBasisUnknownYear,
      rothEarningsIncome: r2(rothEarningsIncome),
      healthPremiumGross: r2(healthPremiumGrossYear),
      healthPremiumNet: r2(healthPremiumNetYear),
      pretaxEnd: r2(pretax),
      pretaxPrimaryEnd: r2(pretaxP),
      pretaxSpouseEnd: r2(pretaxS),
      filingStatus: effFilingStatus,
      isDeathYear,
      isSurvivorYear,
      rothEnd: r2(roth),
      taxableEnd: r2(taxable),
      hsaEnd: r2(hsa),
      // FIVE-YEAR CLOCK YEAR (Engine Review C9, Build 2 —
      // W3): derived from the ledger — the earliest
      // conversion-lot year the kept settlement's ledgers
      // held before any debit, + 5 — the earlier of the two
      // owners' — but ONLY when both owners' IRA ledgers are
      // known (their opening lots entered, or a $0 opening
      // balance fixing them by construction). With basis
      // unknown, the legacy derivation stands in — a year
      // with a conversion prices year + 5, otherwise null —
      // so the landing stays bit-identical on unknown-basis
      // plans. A lot the march itself created this year is
      // in the settlement's earliest year either way, so a
      // same-year conversion withdrawn the same year still
      // shows the clock year its lot implies (2026 → 2031),
      // exactly as before.
      fiveYearClockYear: (() => {
        if (rothLedP.ira.known && rothLedS.ira.known) {
          return settled.earliestRothLotYear != null
            ? settled.earliestRothLotYear + 5
            : null;
        }
        return conversion > 0 ? year + 5 : null;
      })(),
      warnings,
      detail,
      funding,
      spendShortfall: r2(settled.spendDeficit),
      unpaidTax: r2(unpaidTaxYear),
      settlementConverged: settled.settlementConverged,
      settlementMismatchCents: settled.settlementMismatchCents,
      settlementRounds: settled.settlementRounds,
      settlementPasses: settled.settlementPasses,
      settlementStopReason: settled.settlementStopReason,
      settlementInnerStopReason: settled.settlementInnerStopReason,
      ceilingBreached:
        yearCeilings != null &&
        ceilingsActive(yearCeilings) &&
        !respectsCeilings(priced, additional),
      harvestTaxResidualCents,
      harvestTaxConverged,
      harvestTaxIterations,
      harvestTaxStopReason,
    });
  }

  const endingPretaxTotal = pretaxP + pretaxS;
  // Ending after-tax wealth values leftover pre-tax at the
  // heir rate — or, with a preserve reserve set, split: the
  // preserved portion (up to the floor) at its expected exit
  // rate, the excess at the heir rate, the same split the
  // net-cost score uses. No reserve (floor 0): the preserved
  // part is $0 and this is the old formula bit for bit.
  const endingPreserved = Math.min(
    endingPretaxTotal,
    Math.max(0, inputs.preservePretax ?? 0),
  );
  const endingAfterTaxWealth =
    endingPreserved * (1 - (inputs.preserveExitRatePct ?? inputs.heirRatePct) / 100) +
    (endingPretaxTotal - endingPreserved) * (1 - inputs.heirRatePct / 100) +
    roth +
    taxable +
    hsa -
    // (Engine Review C9, Build 3 — W2-D2): lifetime unpaid tax
    // nets out of ending wealth AS STATED — no growth on it,
    // because the engine models no interest on unpaid tax.
    // Unpaid tax is a liability still owed, so a plan whose
    // balances could not pay its assessed tax must not report
    // those balances as wealth while ignoring the debt. Valid
    // plans carry $0 unpaid tax, so their wealth is unchanged
    // bit for bit; an insolvent plan's wealth falls by exactly
    // the unpaid amount and can go negative.
    lifetimeUnpaidTax;
  return {
    years,
    lifetimeFederalTax: r2(lifetimeFederalTax),
    lifetimeStateTax: r2(lifetimeStateTax),
    lifetimePenalty: r2(lifetimePenalty),
    lifetimeIrmaa: r2(lifetimeIrmaa),
    lifetimeAcaKept: r2(lifetimeAcaKept),
    irmaaLookbackMissingYears,
    acaBelow100FplYears,
    cliffCapInoperativeYears,
    earlyWithdrawalUnknownYears,
    rothBasisUnknownYears,
    lifetimeEducationRefundable: r2(lifetimeEducationRefundable),
    lifetimeAmt: r2(lifetimeAmt),
    lifetimeSsCollected: r2(lifetimeSsCollected),
    lifetimeHealthPremiumGross: r2(lifetimeHealthPremiumGross),
    lifetimeHealthPremiumNet: r2(lifetimeHealthPremiumNet),
    lifetimeUnpaidTax: r2(lifetimeUnpaidTax),
    endingPretax: r2(endingPretaxTotal),
    endingRoth: r2(roth),
    endingTaxable: r2(taxable),
    endingHsa: r2(hsa),
    endingAfterTaxWealth: r2(endingAfterTaxWealth),
  };
}

function fmtDollars(n: number): string {
  const neg = n < 0;
  const abs = Math.abs(Math.round(n));
  // Thousands grouping identical to toLocaleString("en-US") for
  // a non-negative integer, without the ICU call — this runs
  // inside every simulated year's detail assembly.
  const s = `$${groupThousands(abs)}`;
  return neg ? `−${s}` : s;
}

export function groupThousands(absInt: number): string {
  const digits = String(absInt);
  let out = "";
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ",";
    out += digits[i];
  }
  return out;
}
