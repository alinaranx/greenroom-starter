/**
 * Greenroom Settlement Generalization Layer — ParsedDealTerms Calculation Engine
 *
 * Step 3 of the Greenroom Generalization Spec v1.
 *
 * Operates on ParsedDealTerms + actuals (TicketSale[], Expense[], Comp[]) and
 * produces an ExtendedCalcResult. This is the new engine; the legacy path in
 * lib/dealMath.ts calls it after running parseLegacyDealToParsedTerms().
 *
 * Supported deal variants (this step):
 *   flat
 *   percentage_of_gross
 *   percentage_of_net
 *   vs + percentage_of_net upside
 *   vs + percentage_of_gross upside
 *   door
 *
 * Not yet supported (returns supported=false + warning):
 *   vs + tiered_percentage_of_net upside
 *   vs + tiered_percentage_of_gross upside
 *   vs + walkout_pot upside
 *
 * Formula adjustments (tier_ratchet, walkout_pot, percentage_escalator)
 * are parsed and visible but not yet applied. Each produces an
 * "unsupported_formula" warning so the result is transparently partial.
 *
 * Recoups: default to recoup_total = 0 in this step. The legacy adapter
 * always produces empty recoupRules; no assumption UI exists yet.
 *
 * Coastal Spell invariant: no hardcoding. The engine calculates from
 * structured ParsedDealTerms. If the result differs from a stored
 * settlement.totalToArtist (e.g. an off-platform concession), the UI
 * surfaces the discrepancy via the "Originally settled at X" pattern.
 */

import type { Expense, TicketSale, Comp } from "@/db/schema";
import type {
  ParsedDealTerms,
  BaseDeal,
  BonusRule,
  SettlementCalculationResult,
  CalculationStep,
  CalculationWarning,
} from "./types";
import { FORMULA_ADJUSTMENT_REGISTRY } from "./registries";
import {
  type FormulaContext,
  type FormulaOutput,
  applyFlat,
  applyPercentageOfGross,
  applyPercentageOfNet,
  applyVsPercentageOfNet,
  applyVsPercentageOfGross,
  applyDoor,
} from "./formulas";

// ─── Public types ─────────────────────────────────────────────────────────────

export type BonusDetail = {
  label: string;
  amount: number;
  reason: string;
};

export type CalculatorActuals = {
  ticketSales: TicketSale[];
  expenses: Expense[];
  /**
   * Optional. When provided, comps where countsTowardGross=true are included
   * in grossBasis at face value. If omitted, comp gross adjustment = 0
   * (same behaviour as before this field existed).
   */
  comps?: Comp[];
  /** Venue capacity — needed to evaluate sellout and capacity-threshold bonuses. */
  venueCapacity?: number;
  /** Override for tickets sold. Defaults to sum of ticketSales.qty. */
  ticketsSold?: number;
};

/**
 * Extends SettlementCalculationResult with two extra fields needed only by
 * the compatibility wrapper in lib/dealMath.ts:
 *
 *   rawTotalExpenses   — sum of non-absorbed expenses BEFORE any capping.
 *                        The legacy UI header shows this as "Total expenses
 *                        (passed through)" and expects the uncapped figure.
 *
 *   bonusesApplied     — per-bonus detail for the "bonuses applied" UI row.
 *   bonusesNotTriggered— per-bonus detail for the "bonuses not triggered" card.
 */
export type ExtendedCalcResult = SettlementCalculationResult & {
  rawTotalExpenses: number;
  bonusesApplied: BonusDetail[];
  bonusesNotTriggered: BonusDetail[];
};

// ─── Main entry point ─────────────────────────────────────────────────────────

/**
 * Calculate artist settlement from ParsedDealTerms + actuals.
 *
 * Called by the legacy calculateSettlement() wrapper in lib/dealMath.ts after
 * the legacy Deal row is adapted via parseLegacyDealToParsedTerms().
 * Can also be called directly once the LLM parsing path (Step 4+) is built.
 */
export function calculateFromParsedTerms(
  parsedTerms: ParsedDealTerms,
  actuals: CalculatorActuals,
): ExtendedCalcResult {
  const warnings: CalculationWarning[] = [];

  // ── 1. Raw actuals ────────────────────────────────────────────────────────

  const grossRaw = actuals.ticketSales.reduce((s, t) => s + t.gross, 0);
  const fees = actuals.ticketSales.reduce((s, t) => s + t.fees, 0);
  const compAdj = computeCompGrossAdjustment(actuals.comps);
  const grossBasis = grossRaw + compAdj;
  const netBasis = grossBasis - fees;
  const tickets =
    actuals.ticketsSold ??
    actuals.ticketSales.reduce((s, t) => s + (t.qty ?? 0), 0);
  const rawTotalExpenses = actuals.expenses
    .filter((e) => !e.absorbedByVenue)
    .reduce((s, e) => s + e.amount, 0);

  // ── 2. Block on missing required values ───────────────────────────────────
  // The legacy adapter sets missing required fields to 0 and adds an open
  // missing_required_deal_value flag. We must not calculate on a placeholder 0.

  const missingFlag = parsedTerms.ambiguityFlags.find(
    (f) => f.type === "missing_required_deal_value" && f.status === "open",
  );
  if (missingFlag) {
    return makeUnsupported(parsedTerms, missingFlag.evidence, warnings);
  }

  // ── 3. Warn about formula adjustments ────────────────────────────────────
  // Formula adjustments are parsed and displayed but not yet applied to the
  // calculation. Each one emits a warning so the result is transparently partial.

  for (const fa of parsedTerms.formulaAdjustments) {
    const meta = FORMULA_ADJUSTMENT_REGISTRY[fa.type];
    warnings.push({
      type: "unsupported_formula",
      message:
        `${meta.label} is present on this deal but is not yet applied ` +
        `by the in-app engine. Result uses the base formula only.`,
    });
  }

  // ── 4. Expense allowance ──────────────────────────────────────────────────

  const baseDeal = parsedTerms.baseDeal;
  const caps = extractDealCaps(baseDeal);
  const { allowedExpenses, allowedExpensesNote } = computeAllowedExpenses(
    actuals.expenses,
    caps.expenseCap,
    caps.hospitalityCap,
  );

  // ── 5. Bonus evaluation ───────────────────────────────────────────────────

  const { earned, notTriggered, bonusTotal } = evaluateBonusRules(
    parsedTerms.bonusRules,
    { grossBasis, netBasis, tickets, venueCapacity: actuals.venueCapacity },
    warnings,
  );

  const earnedBonusSteps: CalculationStep[] = earned.map((b) => ({
    label: b.label,
    value: b.amount,
    note: b.reason,
  }));

  const ctx: FormulaContext = {
    grossBasis,
    fees,
    netBasis,
    allowedExpenses,
    allowedExpensesNote,
    earnedBonusTotal: bonusTotal,
    earnedBonusSteps,
  };

  // ── 6. Formula dispatch ───────────────────────────────────────────────────

  const output = dispatchFormula(baseDeal, ctx, warnings);
  if (output === null) {
    return makeUnsupported(
      parsedTerms,
      "This deal's upside structure is not yet supported by the in-app engine.",
      warnings,
    );
  }

  // ── 7. Result ─────────────────────────────────────────────────────────────

  return {
    showId: parsedTerms.showId,
    supported: true,
    dealType: baseDeal.dealType,
    totalToArtist: round2(output.totalToArtist),
    grossBoxOffice: grossBasis,
    netBoxOffice: netBasis,
    totalExpensesUsed: allowedExpenses,
    totalRecoupsUsed: 0,
    totalBonusUsed: bonusTotal,
    steps: output.steps,
    finalFormula: output.finalFormula,
    warnings,
    rawTotalExpenses,
    bonusesApplied: earned,
    bonusesNotTriggered: notTriggered,
  };
}

// ─── Formula dispatch ─────────────────────────────────────────────────────────

function dispatchFormula(
  baseDeal: BaseDeal,
  ctx: FormulaContext,
  warnings: CalculationWarning[],
): FormulaOutput | null {
  switch (baseDeal.dealType) {
    case "flat":
      return applyFlat(baseDeal.guaranteeAmount, ctx);

    case "percentage_of_gross":
      return applyPercentageOfGross(baseDeal.percentage, ctx);

    case "percentage_of_net":
      return applyPercentageOfNet(baseDeal.percentage, ctx);

    case "door":
      return applyDoor(ctx);

    case "vs": {
      const { upside } = baseDeal;

      if (upside.type === "percentage_of_net") {
        return applyVsPercentageOfNet(
          baseDeal.guaranteeAmount,
          upside.percentage,
          ctx,
        );
      }

      if (upside.type === "percentage_of_gross") {
        return applyVsPercentageOfGross(
          baseDeal.guaranteeAmount,
          upside.percentage,
          ctx,
        );
      }

      // tiered_percentage_of_net, tiered_percentage_of_gross, walkout_pot
      warnings.push({
        type: "unsupported_formula",
        message:
          `Vs deal with "${upside.type}" upside is not yet supported ` +
          `by the in-app engine.`,
      });
      return null;
    }
  }
}

// ─── Expense cap logic ────────────────────────────────────────────────────────

/**
 * Extracts applicable expense and hospitality caps from the base deal.
 * Gross-basis deal variants have no expense deductions so both caps are absent.
 */
function extractDealCaps(baseDeal: BaseDeal): {
  expenseCap: number | undefined;
  hospitalityCap: number | undefined;
} {
  switch (baseDeal.dealType) {
    case "flat":
    case "percentage_of_gross":
      return { expenseCap: undefined, hospitalityCap: undefined };

    case "percentage_of_net":
      return {
        expenseCap: baseDeal.expenseCap,
        hospitalityCap: baseDeal.hospitalityCap,
      };

    case "door":
      return {
        expenseCap: baseDeal.expenseCap,
        hospitalityCap: baseDeal.hospitalityCap,
      };

    case "vs": {
      const up = baseDeal.upside;
      if (
        up.type === "percentage_of_net" ||
        up.type === "tiered_percentage_of_net"
      ) {
        return { expenseCap: up.expenseCap, hospitalityCap: up.hospitalityCap };
      }
      if (up.type === "walkout_pot") {
        return { expenseCap: up.expenseCap, hospitalityCap: up.hospitalityCap };
      }
      // percentage_of_gross and tiered_percentage_of_gross: no expense deductions
      return { expenseCap: undefined, hospitalityCap: undefined };
    }
  }
}

/**
 * Computes allowed expenses by:
 *   1. Applying hospitalityCap to hospitality-category expenses.
 *   2. Adding capped hospitality to all other non-absorbed expenses.
 *   3. Applying expenseCap to the combined total.
 *
 * Using the expense `category` field to identify hospitality is feasible
 * because all expense rows carry a category. A note is returned when
 * either cap was actually triggered.
 */
function computeAllowedExpenses(
  expenses: Expense[],
  expenseCap: number | undefined,
  hospitalityCap: number | undefined,
): { allowedExpenses: number; allowedExpensesNote: string | undefined } {
  const nonAbsorbed = expenses.filter((e) => !e.absorbedByVenue);

  const hospRaw = nonAbsorbed
    .filter((e) => e.category === "hospitality")
    .reduce((s, e) => s + e.amount, 0);
  const otherRaw = nonAbsorbed
    .filter((e) => e.category !== "hospitality")
    .reduce((s, e) => s + e.amount, 0);

  const hospCapped =
    hospitalityCap != null ? Math.min(hospRaw, hospitalityCap) : hospRaw;
  const hospCapApplied = hospitalityCap != null && hospRaw > hospitalityCap;

  const combined = hospCapped + otherRaw;

  const allowed = expenseCap != null ? Math.min(combined, expenseCap) : combined;
  const expCapApplied = expenseCap != null && combined > expenseCap;

  const parts: string[] = [];
  if (hospCapApplied)
    parts.push(
      `Hospitality capped at $${hospitalityCap!.toLocaleString("en-US")}`,
    );
  if (expCapApplied)
    parts.push(
      `Expense cap of $${expenseCap!.toLocaleString("en-US")} applied`,
    );

  return {
    allowedExpenses: allowed,
    allowedExpensesNote: parts.length > 0 ? parts.join("; ") : undefined,
  };
}

// ─── Comp gross adjustment ────────────────────────────────────────────────────

function computeCompGrossAdjustment(comps: Comp[] | undefined): number {
  if (!comps || comps.length === 0) return 0;
  return comps
    .filter((c) => c.countsTowardGross)
    .reduce((s, c) => s + c.count * c.faceValue, 0);
}

// ─── Bonus evaluation ─────────────────────────────────────────────────────────

type BonusEvalContext = {
  grossBasis: number;
  netBasis: number;
  tickets: number;
  venueCapacity: number | undefined;
};

/**
 * Evaluates each BonusRule against the show's actuals.
 *
 * All earned bonuses are summed (default stacking behaviour). If an open
 * bonus_stacking_unclear flag is present on the parsed terms, Module 3 will
 * eventually offer stacking assumption options; for now we sum and emit no
 * warning (the flag itself is the Module 2 signal).
 *
 * Sellout and capacity-threshold bonuses require venueCapacity. When absent,
 * a missing_required_value warning is added and the bonus is reported as
 * not triggered.
 */
function evaluateBonusRules(
  rules: BonusRule[],
  ctx: BonusEvalContext,
  warnings: CalculationWarning[],
): { earned: BonusDetail[]; notTriggered: BonusDetail[]; bonusTotal: number } {
  const earned: BonusDetail[] = [];
  const notTriggered: BonusDetail[] = [];

  for (const rule of rules) {
    switch (rule.type) {
      case "gross_threshold_bonus": {
        const hit = ctx.grossBasis >= rule.thresholdGross;
        (hit ? earned : notTriggered).push({
          label: rule.label,
          amount: rule.amount,
          reason: hit
            ? `Gross $${ctx.grossBasis.toLocaleString("en-US")} ≥ $${rule.thresholdGross.toLocaleString("en-US")}`
            : `Gross $${ctx.grossBasis.toLocaleString("en-US")} < $${rule.thresholdGross.toLocaleString("en-US")}`,
        });
        break;
      }

      case "net_threshold_bonus": {
        const hit = ctx.netBasis >= rule.thresholdNet;
        (hit ? earned : notTriggered).push({
          label: rule.label,
          amount: rule.amount,
          reason: hit
            ? `Net $${ctx.netBasis.toLocaleString("en-US")} ≥ $${rule.thresholdNet.toLocaleString("en-US")}`
            : `Net $${ctx.netBasis.toLocaleString("en-US")} < $${rule.thresholdNet.toLocaleString("en-US")}`,
        });
        break;
      }

      case "attendance_threshold_bonus": {
        const hit = ctx.tickets >= rule.thresholdTickets;
        (hit ? earned : notTriggered).push({
          label: rule.label,
          amount: rule.amount,
          reason: hit
            ? `${ctx.tickets} tickets ≥ ${rule.thresholdTickets}`
            : `${ctx.tickets} tickets < ${rule.thresholdTickets}`,
        });
        break;
      }

      case "capacity_threshold_bonus": {
        if (ctx.venueCapacity == null) {
          warnings.push({
            type: "missing_required_value",
            message: `Capacity threshold bonus "${rule.label}" cannot be evaluated — venue capacity is unknown.`,
          });
          notTriggered.push({
            label: rule.label,
            amount: rule.amount,
            reason: "Venue capacity unknown — can't evaluate",
          });
        } else {
          const pct = ctx.tickets / ctx.venueCapacity;
          const hit = pct >= rule.thresholdCapacityPct;
          (hit ? earned : notTriggered).push({
            label: rule.label,
            amount: rule.amount,
            reason: hit
              ? `${(pct * 100).toFixed(0)}% capacity ≥ ${(rule.thresholdCapacityPct * 100).toFixed(0)}%`
              : `${(pct * 100).toFixed(0)}% capacity < ${(rule.thresholdCapacityPct * 100).toFixed(0)}%`,
          });
        }
        break;
      }

      case "sellout_bonus": {
        if (ctx.venueCapacity == null) {
          warnings.push({
            type: "missing_required_value",
            message: `Sellout bonus "${rule.label}" cannot be evaluated — venue capacity is unknown.`,
          });
          notTriggered.push({
            label: rule.label,
            amount: rule.amount,
            reason: "Venue capacity unknown — can't evaluate",
          });
        } else {
          const hit = ctx.tickets >= ctx.venueCapacity * 0.95;
          (hit ? earned : notTriggered).push({
            label: rule.label,
            amount: rule.amount,
            reason: hit
              ? `${ctx.tickets} of ${ctx.venueCapacity} sold (≥95%)`
              : `${ctx.tickets} of ${ctx.venueCapacity} sold (sellout = ≥95%)`,
          });
        }
        break;
      }
    }
  }

  return {
    earned,
    notTriggered,
    bonusTotal: earned.reduce((s, b) => s + b.amount, 0),
  };
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function makeUnsupported(
  parsedTerms: ParsedDealTerms,
  reason: string,
  existingWarnings: CalculationWarning[],
): ExtendedCalcResult {
  return {
    showId: parsedTerms.showId,
    supported: false,
    dealType: parsedTerms.baseDeal.dealType,
    totalToArtist: 0,
    grossBoxOffice: 0,
    netBoxOffice: 0,
    totalExpensesUsed: 0,
    totalRecoupsUsed: 0,
    totalBonusUsed: 0,
    steps: [],
    finalFormula: "",
    warnings: [
      ...existingWarnings,
      { type: "missing_required_value" as const, message: reason },
    ],
    rawTotalExpenses: 0,
    bonusesApplied: [],
    bonusesNotTriggered: [],
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
