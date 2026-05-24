/**
 * Greenroom Settlement Generalization Layer — Pure Formula Functions
 *
 * Step 3 of the Greenroom Generalization Spec v1.
 *
 * Each function takes pre-computed numerical inputs (FormulaContext) and
 * returns a structured FormulaOutput with the payout, calculation steps,
 * and formula string.
 *
 * These are pure functions — no DB access, no side effects, no imports from
 * registries or adapters. The calculation engine in calculator.ts wires them
 * to ParsedDealTerms dispatch.
 *
 * Step format for `flat` and `percentage_of_gross` intentionally matches the
 * legacy dealMath.ts output exactly so the existing UI rendering is unchanged
 * for those deal types.
 */

import type { CalculationStep, WorksheetLine, AssumptionGroupType, StepSource } from "./types";

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Pre-computed actuals and bonus totals threaded into each formula function.
 * All capping (expense cap, hospitality cap) has already been applied before
 * these values arrive here.
 */
export type FormulaContext = {
  /** Gross box office after any comp gross adjustment. */
  grossBasis: number;
  /** Ticketing fees deducted from gross. */
  fees: number;
  /** grossBasis − fees. */
  netBasis: number;
  /**
   * Allowed expenses after applying hospitality cap then expense cap.
   * For flat and percentage_of_gross deals this will equal rawTotalExpenses
   * since no caps apply.
   */
  allowedExpenses: number;
  /**
   * Human-readable note attached to the allowed-expenses step when capping
   * was applied. Examples:
   *   "Expense cap of $2,500 applied"
   *   "Hospitality capped at $500; expense cap of $2,500 applied"
   */
  allowedExpensesNote?: string;
  /** Sum of all earned bonus amounts. */
  earnedBonusTotal: number;
  /** CalculationStep entries for each earned bonus, appended after main steps. */
  earnedBonusSteps: CalculationStep[];
  /**
   * Worksheet lines for bonus results (earned + notTriggered), pre-built by
   * the engine. When present, formula functions splice them into worksheetLines.
   * When absent (undefined), worksheetLines contains no bonus lines.
   */
  worksheetBonusLines?: WorksheetLine[];
  /**
   * Set when the expense allowance line is driven by an assumption selection
   * (e.g. expense_cap_scope = "listed_categories_only"). The worksheet UI uses
   * this to highlight assumption-controlled lines.
   */
  expenseAssumptionGroup?: AssumptionGroupType;
};

export type FormulaOutput = {
  totalToArtist: number;
  steps: CalculationStep[];
  finalFormula: string;
  /**
   * Structured worksheet lines for the Module 3 WorksheetSection UI.
   * Only covers the formula-specific lines; the engine appends recoup and
   * final-total lines after formula dispatch in calculator.ts.
   *
   * When undefined the legacy `steps` array is used for display (backward
   * compatibility with existing CalcNotesSection rendering).
   */
  worksheetLines?: WorksheetLine[];
};

// ─── Internal helpers ─────────────────────────────────────────────────────────

const pctLabel = (n: number) => `${(n * 100).toFixed(0)}%`;

/** Builds the expense worksheet line, setting source to "assumption" when
 *  the expense allowance is driven by an assumption group selection. */
function makeExpenseLine(ctx: FormulaContext): WorksheetLine {
  const source: StepSource = ctx.expenseAssumptionGroup ? "assumption" : "expenses";
  return {
    id: "expenses",
    label: "Allowed expenses",
    value: -ctx.allowedExpenses,
    source,
    assumptionGroup: ctx.expenseAssumptionGroup,
    note: ctx.allowedExpensesNote,
  };
}

// ─── Formula functions ────────────────────────────────────────────────────────

/**
 * Flat guarantee.
 *   artist_payment = guarantee_amount + earned_bonus_total
 *
 * Step format matches legacy dealMath.ts for backward compatibility.
 */
export function applyFlat(
  guaranteeAmount: number,
  ctx: FormulaContext,
): FormulaOutput {
  const total = guaranteeAmount + ctx.earnedBonusTotal;
  const worksheetLines: WorksheetLine[] = [
    {
      id: "guarantee",
      label: "Flat guarantee",
      value: guaranteeAmount,
      source: "deal",
      note: "No expense deductions. The guarantee is the floor.",
    },
    ...(ctx.worksheetBonusLines ?? []),
  ];
  return {
    totalToArtist: total,
    steps: [
      {
        label: "Flat guarantee",
        value: guaranteeAmount,
        note: "No expense deductions. The guarantee is the floor.",
      },
      ...ctx.earnedBonusSteps,
    ],
    finalFormula:
      ctx.earnedBonusTotal > 0
        ? `flat ${guaranteeAmount} + bonuses ${ctx.earnedBonusTotal} = ${total.toFixed(2)}`
        : `flat guarantee = ${guaranteeAmount}`,
    worksheetLines,
  };
}

/**
 * Percentage of gross.
 *   artist_payment = gross_basis × percentage + earned_bonus_total
 *
 * Step format matches legacy dealMath.ts for backward compatibility.
 */
export function applyPercentageOfGross(
  percentage: number,
  ctx: FormulaContext,
): FormulaOutput {
  const payout = ctx.grossBasis * percentage;
  const total = payout + ctx.earnedBonusTotal;
  const worksheetLines: WorksheetLine[] = [
    { id: "gross", label: "Gross box office", value: ctx.grossBasis, source: "tickets" },
    {
      id: "pct_gross",
      label: `× ${pctLabel(percentage)}`,
      value: payout,
      source: "deal",
      isSubtotal: true,
      note: "Percentage of gross — no expense deductions.",
    },
    ...(ctx.worksheetBonusLines ?? []),
  ];
  return {
    totalToArtist: total,
    steps: [
      { label: "Gross box office", value: ctx.grossBasis },
      {
        label: `× ${pctLabel(percentage)}`,
        value: payout,
        note: "Percentage of gross — no expense deductions.",
      },
      ...ctx.earnedBonusSteps,
    ],
    finalFormula:
      ctx.earnedBonusTotal > 0
        ? `gross × ${percentage} + bonuses = ${total.toFixed(2)}`
        : `gross × ${percentage} = ${payout.toFixed(2)}`,
    worksheetLines,
  };
}

/**
 * Percentage of net.
 *   net_after_expenses = net_basis − allowed_expenses
 *   artist_payment = max(0, net_after_expenses × percentage) + bonuses
 */
export function applyPercentageOfNet(
  percentage: number,
  ctx: FormulaContext,
): FormulaOutput {
  const netAfterExpenses = ctx.netBasis - ctx.allowedExpenses;
  const payout = Math.max(0, netAfterExpenses * percentage);
  const total = payout + ctx.earnedBonusTotal;
  const worksheetLines: WorksheetLine[] = [
    { id: "gross", label: "Gross box office", value: ctx.grossBasis, source: "tickets" },
    { id: "fees", label: "Less ticketing fees", value: -ctx.fees, source: "tickets" },
    { id: "net_box_office", label: "Net box office", value: ctx.netBasis, source: "tickets", isSubtotal: true },
    makeExpenseLine(ctx),
    { id: "net_after_exp", label: "Net after expenses", value: netAfterExpenses, source: "expenses", isSubtotal: true },
    { id: "pct_payout", label: `× ${pctLabel(percentage)} of net`, value: payout, source: "deal" },
    ...(ctx.worksheetBonusLines ?? []),
  ];
  return {
    totalToArtist: total,
    steps: [
      {
        label: "Net after expenses",
        value: netAfterExpenses,
        note: ctx.allowedExpensesNote,
      },
      {
        label: `× ${pctLabel(percentage)} of net`,
        value: payout,
      },
      ...ctx.earnedBonusSteps,
    ],
    finalFormula:
      ctx.earnedBonusTotal > 0
        ? `(net − expenses) × ${percentage} + bonuses = ${total.toFixed(2)}`
        : `(net − expenses) × ${percentage} = ${payout.toFixed(2)}`,
    worksheetLines,
  };
}

/**
 * Vs deal — percentage of net upside.
 *   net_after_expenses = net_basis − allowed_expenses
 *   pct_payout = max(0, net_after_expenses × percentage)
 *   base_payment = max(guarantee_amount, pct_payout)
 *   artist_payment = base_payment + bonuses
 */
export function applyVsPercentageOfNet(
  guaranteeAmount: number,
  percentage: number,
  ctx: FormulaContext,
): FormulaOutput {
  const netAfterExpenses = ctx.netBasis - ctx.allowedExpenses;
  const pctPayout = Math.max(0, netAfterExpenses * percentage);
  const base = Math.max(guaranteeAmount, pctPayout);
  const total = base + ctx.earnedBonusTotal;
  const floorApplied = pctPayout < guaranteeAmount;
  const worksheetLines: WorksheetLine[] = [
    { id: "gross", label: "Gross box office", value: ctx.grossBasis, source: "tickets" },
    { id: "fees", label: "Less ticketing fees", value: -ctx.fees, source: "tickets" },
    { id: "net_box_office", label: "Net box office", value: ctx.netBasis, source: "tickets", isSubtotal: true },
    makeExpenseLine(ctx),
    { id: "net_after_exp", label: "Net after expenses", value: netAfterExpenses, source: "expenses", isSubtotal: true },
    { id: "pct_payout", label: `× ${pctLabel(percentage)} of net`, value: pctPayout, source: "deal" },
    {
      id: "guarantee_floor",
      label: "Guarantee floor",
      value: guaranteeAmount,
      source: "deal",
      note: floorApplied
        ? `Floor applies — percentage payout ${pctPayout.toFixed(2)} is below the guarantee.`
        : `Percentage payout ${pctPayout.toFixed(2)} exceeds the guarantee.`,
    },
    { id: "base_payout", label: "Base payment (greater of guarantee or pct)", value: base, source: "deal", isSubtotal: true },
    ...(ctx.worksheetBonusLines ?? []),
  ];
  return {
    totalToArtist: total,
    steps: [
      {
        label: "Net after expenses",
        value: netAfterExpenses,
        note: ctx.allowedExpensesNote,
      },
      {
        label: `× ${pctLabel(percentage)} of net`,
        value: pctPayout,
      },
      {
        label: "Guarantee floor",
        value: guaranteeAmount,
        note: floorApplied
          ? `Floor applies — percentage payout ${pctPayout.toFixed(2)} is below the guarantee.`
          : `Percentage payout ${pctPayout.toFixed(2)} exceeds the guarantee.`,
      },
      {
        label: "Base payment (greater of guarantee or pct)",
        value: base,
      },
      ...ctx.earnedBonusSteps,
    ],
    finalFormula:
      ctx.earnedBonusTotal > 0
        ? `max(${guaranteeAmount}, (net − expenses) × ${percentage}) + bonuses = ${total.toFixed(2)}`
        : `max(${guaranteeAmount}, (net − expenses) × ${percentage}) = ${base.toFixed(2)}`,
    worksheetLines,
  };
}

/**
 * Vs deal — percentage of gross upside.
 *   pct_payout = gross_basis × percentage
 *   base_payment = max(guarantee_amount, pct_payout)
 *   artist_payment = base_payment + bonuses
 *
 * No expense deductions for gross-basis vs deals.
 */
export function applyVsPercentageOfGross(
  guaranteeAmount: number,
  percentage: number,
  ctx: FormulaContext,
): FormulaOutput {
  const pctPayout = ctx.grossBasis * percentage;
  const base = Math.max(guaranteeAmount, pctPayout);
  const total = base + ctx.earnedBonusTotal;
  const floorApplied = pctPayout < guaranteeAmount;
  const worksheetLines: WorksheetLine[] = [
    { id: "gross", label: "Gross box office", value: ctx.grossBasis, source: "tickets" },
    {
      id: "pct_gross",
      label: `× ${pctLabel(percentage)} of gross`,
      value: pctPayout,
      source: "deal",
      note: "No expense deductions.",
    },
    {
      id: "guarantee_floor",
      label: "Guarantee floor",
      value: guaranteeAmount,
      source: "deal",
      note: floorApplied
        ? `Floor applies — percentage payout ${pctPayout.toFixed(2)} is below the guarantee.`
        : `Percentage payout ${pctPayout.toFixed(2)} exceeds the guarantee.`,
    },
    { id: "base_payout", label: "Base payment (greater of guarantee or pct)", value: base, source: "deal", isSubtotal: true },
    ...(ctx.worksheetBonusLines ?? []),
  ];
  return {
    totalToArtist: total,
    steps: [
      { label: "Gross box office", value: ctx.grossBasis },
      {
        label: `× ${pctLabel(percentage)} of gross`,
        value: pctPayout,
        note: "No expense deductions.",
      },
      {
        label: "Guarantee floor",
        value: guaranteeAmount,
        note: floorApplied
          ? `Floor applies — percentage payout ${pctPayout.toFixed(2)} is below the guarantee.`
          : `Percentage payout ${pctPayout.toFixed(2)} exceeds the guarantee.`,
      },
      {
        label: "Base payment (greater of guarantee or pct)",
        value: base,
      },
      ...ctx.earnedBonusSteps,
    ],
    finalFormula:
      ctx.earnedBonusTotal > 0
        ? `max(${guaranteeAmount}, gross × ${percentage}) + bonuses = ${total.toFixed(2)}`
        : `max(${guaranteeAmount}, gross × ${percentage}) = ${base.toFixed(2)}`,
    worksheetLines,
  };
}

/**
 * Door deal.
 *   artist_payment = max(0, gross_basis − allowed_expenses) + bonuses
 *
 * Expenses are deducted directly from gross (no separate ticketing-fee step).
 */
export function applyDoor(ctx: FormulaContext): FormulaOutput {
  const net = Math.max(0, ctx.grossBasis - ctx.allowedExpenses);
  const total = net + ctx.earnedBonusTotal;
  const worksheetLines: WorksheetLine[] = [
    { id: "gross", label: "Gross box office", value: ctx.grossBasis, source: "tickets" },
    makeExpenseLine(ctx),
    {
      id: "net_to_artist",
      label: "Net to artist (gross − expenses)",
      value: net,
      source: "tickets",
      isSubtotal: true,
      note: "max(0, gross − allowed expenses)",
    },
    ...(ctx.worksheetBonusLines ?? []),
  ];
  return {
    totalToArtist: total,
    steps: [
      { label: "Gross box office", value: ctx.grossBasis },
      {
        label: "Allowed expenses",
        value: ctx.allowedExpenses,
        note: ctx.allowedExpensesNote,
      },
      {
        label: "Net to artist (gross − expenses)",
        value: net,
        note: "max(0, gross − allowed expenses)",
      },
      ...ctx.earnedBonusSteps,
    ],
    finalFormula:
      ctx.earnedBonusTotal > 0
        ? `max(0, gross − expenses) + bonuses = ${total.toFixed(2)}`
        : `max(0, gross − expenses) = ${net.toFixed(2)}`,
    worksheetLines,
  };
}
