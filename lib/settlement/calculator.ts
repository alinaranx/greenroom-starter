/**
 * Greenroom Settlement Generalization Layer — ParsedDealTerms Calculation Engine
 *
 * Steps 3–5A of the Greenroom Generalization Spec v1.
 *
 * Operates on ParsedDealTerms + actuals (TicketSale[], Expense[], Comp[]) and
 * produces an ExtendedCalcResult. This is the new engine; the legacy path in
 * lib/dealMath.ts calls it after running parseLegacyDealToParsedTerms().
 *
 * Supported deal variants:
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
 * Recoups (Step 5A): applied from parsedTerms.recoupRules via resolved
 * assumptions. Treatment for each rule is either concrete (deduct_full,
 * inside_expense_cap, inside_hospitality_cap, exclude) or resolved from
 * SelectedSettlementAssumptions. Default for unclear treatment with no
 * assumption: exclude + warning. Legacy adapter always produces empty
 * recoupRules so this path is inert for all existing data.
 *
 * Assumptions (Step 5A): calculateFromParsedTerms now accepts either a
 * SelectedSettlementAssumptions (raw Module 3 input, resolved internally)
 * or a pre-resolved ResolvedAssumptions. When undefined, all defaults apply.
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
  VsUpside,
  RecoupTreatment,
  SelectedSettlementAssumptions,
  SettlementCalculationResult,
  CalculationStep,
  CalculationWarning,
  WorksheetLine,
  StepSource,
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
import {
  type ResolvedAssumptions,
  resolveAssumptions,
  computeResolvedExpenseBase,
  computeResolvedCompGrossAdjustment,
  applyBonusResolution,
} from "./assumptions";

// ─── Assumptions input union ──────────────────────────────────────────────────

/**
 * The optional third argument to calculateFromParsedTerms.
 *
 * Callers may pass either:
 *   - SelectedSettlementAssumptions: raw Module 3 user selections; the engine
 *     calls resolveAssumptions() internally before calculation.
 *   - ResolvedAssumptions: already resolved (e.g. from a direct resolveAssumptions()
 *     call, or in tests that build a resolved struct directly).
 *
 * When undefined, all calculation defaults apply (no assumption overrides).
 */
export type AssumptionsInput = SelectedSettlementAssumptions | ResolvedAssumptions;

/**
 * Runtime type guard. SelectedSettlementAssumptions has a `selections` array;
 * ResolvedAssumptions has an `expenseMode` string. Both are plain objects with
 * no prototype markers, so we distinguish by property presence.
 */
function isResolvedAssumptions(a: AssumptionsInput): a is ResolvedAssumptions {
  return "expenseMode" in a;
}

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
 * Extends SettlementCalculationResult with extra fields used by the
 * compatibility wrapper in lib/dealMath.ts and the forthcoming
 * WorksheetSection (Module 3):
 *
 *   rawTotalExpenses   — sum of non-absorbed expenses BEFORE any capping.
 *                        The legacy UI header shows this as "Total expenses
 *                        (passed through)" and expects the uncapped figure.
 *
 *   bonusesApplied     — per-bonus detail for the "bonuses applied" UI row.
 *   bonusesNotTriggered— per-bonus detail for the "bonuses not triggered" card.
 *
 *   worksheetLines     — enriched line-by-line breakdown for Module 3
 *                        WorksheetSection. Empty array when the deal is
 *                        unsupported. NOT on SettlementCalculationResult
 *                        (public contract) — only on ExtendedCalcResult.
 */
export type ExtendedCalcResult = SettlementCalculationResult & {
  rawTotalExpenses: number;
  bonusesApplied: BonusDetail[];
  bonusesNotTriggered: BonusDetail[];
  worksheetLines: WorksheetLine[];
};

// ─── Expense cap scope fallback ───────────────────────────────────────────────

/**
 * TEMPORARY FALLBACK — Phase A demo only.
 *
 * Used when expense_cap_scope = "listed_categories_only" but no per-deal
 * listedCategories have been provided by the LLM parsing path.
 *
 * These category names were referenced in one particular venue's deal notes.
 * They are NOT universal expense categories. DO NOT treat as permanent
 * business logic or extend to other deals without explicit LLM-parsed data.
 *
 * Replace with per-deal data from the future LLM intake path (Phase B+).
 */
const EXPENSE_CAP_LISTED_CATEGORIES_FALLBACK: string[] = [
  "sound",
  "lights",
  "production",
  "marketing",
];

// ─── Main entry point ─────────────────────────────────────────────────────────

/**
 * Calculate artist settlement from ParsedDealTerms + actuals.
 *
 * Called by the legacy calculateSettlement() wrapper in lib/dealMath.ts after
 * the legacy Deal row is adapted via parseLegacyDealToParsedTerms().
 * Can also be called directly once the LLM parsing path exists.
 *
 * `assumptionsInput` is optional. When provided it may be:
 *   - SelectedSettlementAssumptions: raw user selections from Module 3.
 *     resolveAssumptions() is called internally; parsedTerms and actuals are
 *     the inputs so ambiguity flags are read correctly.
 *   - ResolvedAssumptions: already resolved by the caller. Used as-is.
 *
 * Applied to calculation when present:
 *   - comp gross adjustment        (compGrossMode)
 *   - allowed expense base         (expenseMode + manual overrides)
 *   - expense and hospitality caps (manualExpenseCap / manualHospitalityCap)
 *   - recoup treatment             (recoupTreatments; deduct_full applied post-formula)
 *   - bonus stacking               (bonusStackingMode)
 *   - percentage basis override    (percentageBasisOverride on vs deals)
 *   - manual deal value overrides  (guarantee, percentage, caps)
 *
 * When undefined, all defaults apply and behaviour is identical to Steps 1–3.
 */
export function calculateFromParsedTerms(
  parsedTerms: ParsedDealTerms,
  actuals: CalculatorActuals,
  assumptionsInput?: AssumptionsInput,
): ExtendedCalcResult {
  // ── 0. Resolve assumptions ────────────────────────────────────────────────
  // If the caller passed raw SelectedSettlementAssumptions, run the resolver
  // now so the rest of the function always works against ResolvedAssumptions.
  // If already resolved (or undefined), use as-is.
  const resolved: ResolvedAssumptions | undefined = assumptionsInput
    ? isResolvedAssumptions(assumptionsInput)
      ? assumptionsInput
      : resolveAssumptions(parsedTerms, { expenses: actuals.expenses, comps: actuals.comps }, assumptionsInput)
    : undefined;

  // Prepend assumption-resolution warnings so they appear before engine warnings.
  const warnings: CalculationWarning[] = resolved ? [...resolved.warnings] : [];

  // ── 1. Raw actuals ────────────────────────────────────────────────────────

  const grossRaw = actuals.ticketSales.reduce((s, t) => s + t.gross, 0);
  const fees = actuals.ticketSales.reduce((s, t) => s + t.fees, 0);
  // Use resolved comp gross mode when assumptions are present; fall back to
  // the default countsTowardGross filter otherwise.
  const compAdj = resolved
    ? computeResolvedCompGrossAdjustment(actuals.comps, resolved)
    : computeCompGrossAdjustment(actuals.comps);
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

  // Apply manual deal value overrides before cap extraction. ParsedDealTerms
  // is never mutated; overrides are applied as a local shallow copy.
  const baseDeal = resolved
    ? applyManualDealOverrides(parsedTerms.baseDeal, resolved)
    : parsedTerms.baseDeal;

  const rawCaps = extractDealCaps(baseDeal);
  // Manual cap overrides from assumptions take precedence over parsed caps.
  const caps = {
    expenseCap: resolved?.manualExpenseCap ?? rawCaps.expenseCap,
    hospitalityCap: resolved?.manualHospitalityCap ?? rawCaps.hospitalityCap,
  };

  // ── 4a. Recoup pre-computation ────────────────────────────────────────────
  // Recoup rules are categorised before expense computation because
  // inside_expense_cap and inside_hospitality_cap treatments add to the
  // expense pools before cap application.
  //
  // Legacy adapter always produces recoupRules = [] so this is a no-op for
  // all existing data. Only live for future LLM-parsed ParsedDealTerms.
  const recoupTotals = computeRecoupTotals(parsedTerms, resolved, warnings);

  let allowedExpenses: number;
  let allowedExpensesNote: string | undefined;

  if (resolved && (resolved.expenseMode !== "recorded" || resolved.expenseCapScope === "negotiated_adjustment")) {
    // Manual total override, signed adjustment, or negotiated expense scope:
    // compute a scalar pre-cap base, then apply only the expenseCap.
    //
    // hospitalityCap is a line-level concept and does not apply to a manually-
    // entered aggregate total, so it is skipped here.
    //
    // inside_hospitality_cap and inside_expense_cap recoups are treated as
    // additions to the scalar base before expenseCap (best-effort; no
    // hospitality split is possible when the expense total is manual).
    let resolvedBase: number;
    let note: string | undefined;

    if (resolved.expenseCapScope === "negotiated_adjustment") {
      const amt = resolved.negotiatedExpenseAmount ?? rawTotalExpenses;
      resolvedBase = amt;
      note = `Negotiated expense basis: $${amt.toLocaleString("en-US")}`;
    } else {
      ({ resolvedBase, note } = computeResolvedExpenseBase(actuals.expenses, resolved));
    }
    const recoupAddition =
      recoupTotals.expenseCapAddition + recoupTotals.hospitalityCapAddition;
    const combinedBase = resolvedBase + recoupAddition;
    const capApplied = caps.expenseCap != null && combinedBase > caps.expenseCap;
    allowedExpenses =
      caps.expenseCap != null
        ? Math.min(combinedBase, caps.expenseCap)
        : combinedBase;
    const parts: string[] = [];
    if (note) parts.push(note);
    if (recoupAddition > 0)
      parts.push(
        `Recoup-as-expense: +$${recoupAddition.toLocaleString("en-US")}`,
      );
    if (capApplied)
      parts.push(
        `Expense cap of $${caps.expenseCap!.toLocaleString("en-US")} applied`,
      );
    allowedExpensesNote = parts.length > 0 ? parts.join("; ") : undefined;
  } else {
    // Default recorded path: filter by absorbedByVenue, apply caps including
    // the hospitalityCap line-level split. Identical to pre-Step-4 behaviour
    // when no recoup additions are present.
    //
    // When expense_cap_scope = "listed_categories_only", pre-filter to only
    // the named categories before passing to computeAllowedExpenses. This
    // restricts which expenses contribute to the expense cap.
    const expensesForCap =
      resolved?.expenseCapScope === "listed_categories_only"
        ? actuals.expenses.filter((e) => {
            if (e.absorbedByVenue) return false;
            const categoryList =
              resolved.listedCategories ?? EXPENSE_CAP_LISTED_CATEGORIES_FALLBACK;
            return categoryList.includes(e.category);
          })
        : actuals.expenses;

    ({ allowedExpenses, allowedExpensesNote } = computeAllowedExpenses(
      expensesForCap,
      caps.expenseCap,
      caps.hospitalityCap,
      recoupTotals.hospitalityCapAddition,
      recoupTotals.expenseCapAddition,
    ));

    // Prepend a scope note when category filtering was applied.
    if (resolved?.expenseCapScope === "listed_categories_only") {
      const categoryList =
        resolved.listedCategories ?? EXPENSE_CAP_LISTED_CATEGORIES_FALLBACK;
      const scopeNote = `Expense scope: listed categories only (${categoryList.join(", ")})`;
      allowedExpensesNote = allowedExpensesNote
        ? `${scopeNote}; ${allowedExpensesNote}`
        : scopeNote;
    }
  }

  // ── 5. Bonus evaluation ───────────────────────────────────────────────────

  const { earned, notTriggered, bonusTotal: rawBonusTotal } = evaluateBonusRules(
    parsedTerms.bonusRules,
    { grossBasis, netBasis, tickets, venueCapacity: actuals.venueCapacity },
    warnings,
    resolved,
  );

  // Apply stacking mode and any manual bonus override from assumptions.
  // When no assumptions are present, applyBonusResolution defaults to summing
  // all earned bonuses (allow_stacking), matching legacy behaviour exactly.
  const bonusTotal = resolved
    ? applyBonusResolution(earned, resolved)
    : rawBonusTotal;

  const earnedBonusSteps: CalculationStep[] = earned.map((b) => ({
    label: b.label,
    value: b.amount,
    note: b.reason,
  }));

  // Build worksheet bonus lines for Module 3 display.
  // Earned bonuses are included with positive values; not-triggered bonuses
  // are included with isNotTriggered=true so the UI can grey them out.
  const worksheetBonusLines: WorksheetLine[] = [
    ...earned.map((b, i) => ({
      id: `bonus_${i}`,
      label: b.label,
      value: b.amount,
      note: b.reason,
      source: "bonus" as StepSource,
    })),
    ...notTriggered.map((b, i) => ({
      id: `bonus_skip_${i}`,
      label: b.label,
      value: b.amount,
      note: b.reason,
      source: "bonus" as StepSource,
      isNotTriggered: true,
    })),
  ];

  const ctx: FormulaContext = {
    grossBasis,
    fees,
    netBasis,
    allowedExpenses,
    allowedExpensesNote,
    earnedBonusTotal: bonusTotal,
    earnedBonusSteps,
    worksheetBonusLines,
    expenseAssumptionGroup:
      resolved?.expenseCapScope === "listed_categories_only" ||
      resolved?.expenseCapScope === "negotiated_adjustment"
        ? "expense_cap_scope"
        : undefined,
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

  // Apply deduct_full recoup. This is a post-formula deduction from artist
  // payment. inside_expense_cap and inside_hospitality_cap recoups were
  // already consumed in step 4a via the expense pool; they are NOT deducted
  // again here.
  const deductFull = recoupTotals.deductFullTotal;
  const preRecoupTotal = output.totalToArtist;
  const postRecoupTotal = Math.max(0, preRecoupTotal - deductFull);

  if (deductFull > 0 && preRecoupTotal - deductFull < 0) {
    warnings.push({
      type: "open_ambiguity",
      message:
        `Recoup deduction of $${deductFull.toLocaleString("en-US")} exceeds ` +
        `the calculated artist payment of $${preRecoupTotal.toLocaleString("en-US")}. ` +
        "Artist payment has been floored at $0.",
    });
  }

  // Build a recoup step to show in the calculation worksheet when relevant.
  const recoupSteps: CalculationStep[] =
    deductFull > 0
      ? [
          {
            label: "Recoup deduction",
            value: -deductFull,
            note: "Deducted per deal terms (treatment: deduct_full).",
          },
        ]
      : [];

  // Assemble worksheetLines: formula lines + optional recoup deduction + final total.
  const worksheetLines: WorksheetLine[] = output.worksheetLines
    ? [
        ...output.worksheetLines,
        ...(deductFull > 0
          ? [
              {
                id: "recoup_deduction",
                label: "Recoup deduction",
                value: -deductFull,
                source: "recoup" as StepSource,
                note: "Deducted per deal terms (treatment: deduct_full).",
              },
            ]
          : []),
        {
          id: "total_to_artist",
          label: "Total to artist",
          value: round2(postRecoupTotal),
          source: "deal" as StepSource,
          isFinal: true,
        },
      ]
    : [];

  return {
    showId: parsedTerms.showId,
    supported: true,
    dealType: baseDeal.dealType,
    totalToArtist: round2(postRecoupTotal),
    grossBoxOffice: grossBasis,
    netBoxOffice: netBasis,
    totalExpensesUsed: allowedExpenses,
    totalRecoupsUsed: deductFull,
    totalBonusUsed: bonusTotal,
    steps: [...output.steps, ...recoupSteps],
    finalFormula:
      deductFull > 0
        ? `${output.finalFormula} − recoup ${deductFull} = ${round2(postRecoupTotal)}`
        : output.finalFormula,
    warnings,
    rawTotalExpenses,
    bonusesApplied: earned,
    bonusesNotTriggered: notTriggered,
    worksheetLines,
  };
}

// ─── Recoup pre-computation ────────────────────────────────────────────────────

/**
 * Categorises all recoup rules in parsedTerms and returns three pre-computed
 * totals consumed by step 4 / step 7 of the calculation engine.
 *
 * Treatments:
 *   deduct_full          → deducted from artist payment AFTER formula output
 *   inside_expense_cap   → added to the combined expense pool BEFORE expenseCap
 *   inside_hospitality_cap → added to the hospitality pool BEFORE hospitalityCap
 *   exclude              → not applied (no-op)
 *
 * For unclear treatment, the resolved.recoupTreatments map is consulted.
 * Default when no resolved or no entry: exclude + open_ambiguity warning.
 *
 * Legacy adapter always produces recoupRules = [] so this function is a no-op
 * for all existing data. Live only for future LLM-parsed ParsedDealTerms.
 */
type RecoupTotals = {
  /** Subtracted from totalToArtist after formula output. */
  deductFullTotal: number;
  /** Added to hospitality expense pool before hospitalityCap. */
  hospitalityCapAddition: number;
  /** Added to combined expense pool before expenseCap. */
  expenseCapAddition: number;
};

function computeRecoupTotals(
  parsedTerms: ParsedDealTerms,
  resolved: ResolvedAssumptions | undefined,
  warnings: CalculationWarning[],
): RecoupTotals {
  const totals: RecoupTotals = {
    deductFullTotal: 0,
    hospitalityCapAddition: 0,
    expenseCapAddition: 0,
  };

  for (const recoup of parsedTerms.recoupRules) {
    // Determine effective treatment.
    let treatment: Exclude<RecoupTreatment, "unclear">;

    if (recoup.treatment === "unclear") {
      const mapped = resolved?.recoupTreatments[recoup.id];
      if (mapped !== undefined) {
        treatment = mapped;
      } else {
        // No assumption available. Warnings for this case are emitted by
        // resolveAssumptions() and are already in resolved.warnings (prepended
        // to the engine's warning list above). When resolved is undefined
        // entirely, emit the warning directly here.
        if (!resolved) {
          warnings.push({
            type: "open_ambiguity",
            message:
              `Recoup "${recoup.label}" has unclear treatment and no assumptions ` +
              "were provided. Defaulting to exclude — not deducted from artist payment.",
          });
        }
        treatment = "exclude";
      }
    } else {
      treatment = recoup.treatment;
    }

    if (treatment === "exclude") continue;

    // A recoup with a concrete non-exclude treatment but no amount cannot be
    // applied. Emit a warning and skip.
    if (recoup.amount == null) {
      warnings.push({
        type: "missing_required_value",
        message:
          `Recoup "${recoup.label}" has treatment "${treatment}" but no amount — ` +
          "cannot apply. Skipped.",
      });
      continue;
    }

    switch (treatment) {
      case "deduct_full":
        totals.deductFullTotal += recoup.amount;
        break;
      case "inside_expense_cap":
        totals.expenseCapAddition += recoup.amount;
        break;
      case "inside_hospitality_cap":
        totals.hospitalityCapAddition += recoup.amount;
        break;
    }
  }

  return totals;
}

// ─── Manual deal value override application ───────────────────────────────────

/**
 * Returns a local (non-mutating) copy of baseDeal with manual overrides applied.
 *
 * Handles:
 *   - manualGuaranteeAmount → replaces guaranteeAmount on flat / vs deals
 *   - manualPercentage      → replaces percentage on pct_gross / pct_net / vs deals
 *   - percentageBasisOverride → rewrites a vs deal's upside.type
 *     (used when percentage_basis_unclear was open and user picked gross/net)
 *
 * Cap overrides (manualExpenseCap, manualHospitalityCap) are handled separately
 * in the caps object above; they are not applied here to avoid double-application.
 */
function applyManualDealOverrides(
  baseDeal: BaseDeal,
  resolved: ResolvedAssumptions,
): BaseDeal {
  switch (baseDeal.dealType) {
    case "flat": {
      const g = resolved.manualGuaranteeAmount ?? baseDeal.guaranteeAmount;
      if (g === baseDeal.guaranteeAmount) return baseDeal;
      return { ...baseDeal, guaranteeAmount: g };
    }

    case "percentage_of_gross": {
      const p = resolved.manualPercentage ?? baseDeal.percentage;
      if (p === baseDeal.percentage) return baseDeal;
      return { ...baseDeal, percentage: p };
    }

    case "percentage_of_net": {
      const p = resolved.manualPercentage ?? baseDeal.percentage;
      if (p === baseDeal.percentage) return baseDeal;
      return { ...baseDeal, percentage: p };
    }

    case "door":
      // Door deals have no guarantee or percentage fields to override.
      return baseDeal;

    case "vs": {
      let deal = baseDeal;
      if (
        resolved.manualGuaranteeAmount !== undefined &&
        resolved.manualGuaranteeAmount !== deal.guaranteeAmount
      ) {
        deal = { ...deal, guaranteeAmount: resolved.manualGuaranteeAmount };
      }

      // Rewrite upside percentage if manual percentage is set.
      if (
        resolved.manualPercentage !== undefined &&
        (deal.upside.type === "percentage_of_net" ||
          deal.upside.type === "percentage_of_gross")
      ) {
        deal = {
          ...deal,
          upside: { ...deal.upside, percentage: resolved.manualPercentage },
        };
      }

      // Rewrite upside type if percentage basis override is set.
      // Only applies to the simple (non-tiered, non-walkout-pot) variants.
      if (
        resolved.percentageBasisOverride !== undefined &&
        (deal.upside.type === "percentage_of_net" ||
          deal.upside.type === "percentage_of_gross")
      ) {
        const currentPct =
          deal.upside.type === "percentage_of_net" ||
          deal.upside.type === "percentage_of_gross"
            ? (deal.upside as { percentage: number }).percentage
            : 0;
        if (resolved.percentageBasisOverride === "percentage_of_gross") {
          deal = {
            ...deal,
            upside: { type: "percentage_of_gross", percentage: currentPct },
          };
        } else if (resolved.percentageBasisOverride === "percentage_of_net") {
          const existingUpside = deal.upside as Extract<
            VsUpside,
            { type: "percentage_of_net" }
          > & { percentage: number };
          deal = {
            ...deal,
            upside: {
              type: "percentage_of_net",
              percentage: currentPct,
              ...(existingUpside.expenseCap !== undefined
                ? { expenseCap: existingUpside.expenseCap }
                : {}),
              ...(existingUpside.hospitalityCap !== undefined
                ? { hospitalityCap: existingUpside.hospitalityCap }
                : {}),
            },
          };
        }
      }

      return deal;
    }
  }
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
 *   1. Applying hospitalityCap to the hospitality-category expense pool
 *      (optionally augmented by recoup amounts treated as hospitality).
 *   2. Adding capped hospitality to all other non-absorbed expenses
 *      (optionally augmented by recoup amounts treated as capped expense).
 *   3. Applying expenseCap to the combined total.
 *
 * `recoupInHospitality` and `recoupInExpense` are additions from recoup rules
 * whose treatment is inside_hospitality_cap or inside_expense_cap respectively.
 * They are 0 (inert) when no such recoup rules exist. Both default to 0 so
 * all existing call sites without recoup additions continue to work unchanged.
 *
 * A note is returned when any cap was actually triggered or when recoup
 * additions are non-zero.
 */
function computeAllowedExpenses(
  expenses: Expense[],
  expenseCap: number | undefined,
  hospitalityCap: number | undefined,
  recoupInHospitality: number = 0,
  recoupInExpense: number = 0,
): { allowedExpenses: number; allowedExpensesNote: string | undefined } {
  const nonAbsorbed = expenses.filter((e) => !e.absorbedByVenue);

  const hospRaw =
    nonAbsorbed
      .filter((e) => e.category === "hospitality")
      .reduce((s, e) => s + e.amount, 0) + recoupInHospitality;
  const otherRaw =
    nonAbsorbed
      .filter((e) => e.category !== "hospitality")
      .reduce((s, e) => s + e.amount, 0) + recoupInExpense;

  const hospCapped =
    hospitalityCap != null ? Math.min(hospRaw, hospitalityCap) : hospRaw;
  const hospCapApplied = hospitalityCap != null && hospRaw > hospitalityCap;

  const combined = hospCapped + otherRaw;

  const allowed = expenseCap != null ? Math.min(combined, expenseCap) : combined;
  const expCapApplied = expenseCap != null && combined > expenseCap;

  const parts: string[] = [];
  if (recoupInHospitality > 0)
    parts.push(
      `Recoup-as-hospitality: +$${recoupInHospitality.toLocaleString("en-US")}`,
    );
  if (recoupInExpense > 0)
    parts.push(
      `Recoup-as-expense: +$${recoupInExpense.toLocaleString("en-US")}`,
    );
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
 * Stacking is NOT applied here — the returned `bonusTotal` is always the sum
 * of all earned bonuses. The caller applies resolved.bonusStackingMode via
 * applyBonusResolution() after this function returns.
 *
 * When `resolved.bonusBasisOverride` is set and a capacity_threshold_bonus has
 * `capacityBasis = "unclear"`, the override basis is used to evaluate that bonus.
 *
 * Sellout and capacity-threshold bonuses require venueCapacity. When absent,
 * a missing_required_value warning is added and the bonus is reported as
 * not triggered.
 */
function evaluateBonusRules(
  rules: BonusRule[],
  ctx: BonusEvalContext,
  warnings: CalculationWarning[],
  resolved?: ResolvedAssumptions,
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
        // When capacityBasis = "unclear" and the user has selected a basis
        // override, apply it. Otherwise fall through to the rule's own basis.
        const effectiveBasis =
          rule.capacityBasis === "unclear" && resolved?.bonusBasisOverride
            ? resolved.bonusBasisOverride
            : rule.capacityBasis;

        if (effectiveBasis === "paid_attendance") {
          // Evaluate against raw ticket count (not as a fraction of capacity).
          const hit = ctx.tickets >= rule.thresholdCapacityPct;
          (hit ? earned : notTriggered).push({
            label: rule.label,
            amount: rule.amount,
            reason: hit
              ? `${ctx.tickets} tickets ≥ ${rule.thresholdCapacityPct} (paid attendance basis)`
              : `${ctx.tickets} tickets < ${rule.thresholdCapacityPct} (paid attendance basis)`,
          });
        } else if (ctx.venueCapacity == null) {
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
    worksheetLines: [],
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
