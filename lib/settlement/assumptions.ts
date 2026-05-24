/**
 * Greenroom Settlement Generalization Layer — Assumption Resolution
 *
 * Step 4 of the Greenroom Generalization Spec v1.
 *
 * Converts SelectedSettlementAssumptions (user choices from Module 3) plus
 * open AmbiguityFlags from ParsedDealTerms into a ResolvedAssumptions object:
 * a flat, calculation-ready struct consumed by the engine in calculator.ts.
 *
 * Design principles:
 *   - ParsedDealTerms is never mutated. Manual deal-value overrides are carried
 *     as resolved metadata and applied by the engine at call time.
 *   - Actuals (expenses, comps) are not restructured here. The resolver computes
 *     scalar adjustment values only; the engine still owns raw actuals.
 *   - Ambiguity flags are inputs (to drive defaults and warnings), not outputs.
 *   - Every default applied when no selection exists produces a
 *     CalculationWarning so the result is transparent.
 *   - No per-expense or per-comp line-item logic.
 *   - No hardcoded artist names, show IDs, agent names, or agency names.
 *
 * Scope constraints (Step 4):
 *   - No schema changes.
 *   - No seed changes.
 *   - No UI changes.
 *   - settlements.calculationJson is not written.
 *   - LLM intake path is not built.
 *   - Tiered formula functions are not implemented (tier_basis is metadata only).
 */

import type { Expense, Comp } from "@/db/schema";
import type {
  ParsedDealTerms,
  AmbiguityFlag,
  SelectedSettlementAssumptions,
  AssumptionSelection,
  AssumptionGroupType,
  RecoupTreatment,
  CalculationWarning,
} from "./types";

// ─── Public types ─────────────────────────────────────────────────────────────

/**
 * The actuals needed to compute scalar assumption values.
 * Expenses are needed for total_override and adjustment modes.
 * Comps are needed for include_all_face_value mode.
 */
export type AssumptionActuals = {
  expenses: Expense[];
  comps?: Comp[];
};

/**
 * How the allowed expense total is derived.
 *
 *   "recorded"       — use expenses where absorbedByVenue = false (default)
 *   "total_override" — replace the expense total with manualExpenseTotal
 *   "adjustment"     — add manualExpenseAdjustment (signed) to recorded total
 */
export type ExpenseMode = "recorded" | "total_override" | "adjustment";

/**
 * How the comp gross adjustment is computed.
 *
 *   "recorded_flags"       — include comps where countsTowardGross = true (default)
 *   "exclude_all"          — comp gross adjustment = 0
 *   "include_all_face_value" — all comps at face value regardless of flag
 *   "manual_adjustment"    — gross_basis += manualCompGrossAdjustment (signed)
 */
export type CompGrossMode =
  | "recorded_flags"
  | "exclude_all"
  | "include_all_face_value"
  | "manual_adjustment";

/**
 * How multiple earned bonuses are combined.
 *
 *   "allow_stacking" — sum all earned bonuses (default)
 *   "highest_only"   — apply only the highest earned bonus
 *   "manual_total"   — replace bonus total with manualBonusTotal
 */
export type BonusStackingMode = "allow_stacking" | "highest_only" | "manual_total";

/**
 * Override for bonus threshold evaluation basis (used when bonus_basis_unclear
 * or bonus_earned_status_unclear).
 *
 *   "gross"           — evaluate threshold against gross_basis
 *   "net"             — evaluate threshold against net_basis
 *   "paid_attendance" — evaluate against paid tickets sold
 *   "full_capacity"   — evaluate against venue capacity
 *   "manual_override" — bypass evaluation; use manualBonusAmount directly
 */
export type BonusBasisOverride =
  | "gross"
  | "net"
  | "paid_attendance"
  | "full_capacity"
  | "manual_override";

/**
 * Resolved tier basis.
 * Metadata only — tiered formula functions are not yet implemented.
 * The engine records this value in warnings when it detects a formula
 * adjustment but cannot apply it.
 */
export type TierBasisOverride =
  | "gross"
  | "net"
  | "paid_attendance"
  | "capacity_pct";

/**
 * The flat, calculation-ready object produced by resolveAssumptions().
 *
 * The engine reads from this struct instead of from SelectedSettlementAssumptions
 * or AmbiguityFlag[] directly. This separation ensures:
 *   - Calculation logic does not depend on Module 3 option ID strings.
 *   - Defaults are applied once, not scattered across the engine.
 *   - ParsedDealTerms is never mutated.
 */
export type ResolvedAssumptions = {
  // ── Expense treatment ───────────────────────────────────────────────────────
  expenseMode: ExpenseMode;
  /**
   * When expenseMode = "total_override": replaces the allowed expense base
   * before cap application.
   */
  manualExpenseTotal?: number;
  /**
   * When expenseMode = "adjustment": signed delta added to recorded allowed
   * expenses before cap application. Positive = add; negative = reduce.
   */
  manualExpenseAdjustment?: number;

  // ── Comp gross adjustment ───────────────────────────────────────────────────
  compGrossMode: CompGrossMode;
  /**
   * When compGrossMode = "manual_adjustment": signed gross adjustment.
   */
  manualCompGrossAdjustment?: number;

  // ── Recoup treatments ────────────────────────────────────────────────────────
  /**
   * Resolved treatment per recoup rule ID. Only contains entries for RecoupRules
   * where treatment = "unclear" in ParsedDealTerms. Rules with a concrete
   * treatment (deduct_full, exclude, etc.) are handled directly by the engine.
   *
   * Key = RecoupRule.id. Value = the concrete treatment to apply.
   *
   * The spec uses a single show-level assumption group ("recoup_treatment") for
   * all unclear recoups; all unclear rules receive the same resolved treatment.
   */
  recoupTreatments: Record<string, Exclude<RecoupTreatment, "unclear">>;

  // ── Bonus evaluation ────────────────────────────────────────────────────────
  bonusStackingMode: BonusStackingMode;
  /**
   * When bonusStackingMode = "manual_total": the total bonus amount to apply.
   * Bypasses threshold evaluation.
   */
  manualBonusTotal?: number;
  /**
   * When present, overrides how bonus thresholds are evaluated.
   * Applies to bonuses where the natural basis is unclear
   * (capacity_threshold_bonus with capacityBasis = "unclear" is the primary case).
   */
  bonusBasisOverride?: BonusBasisOverride;
  /**
   * When bonusBasisOverride = "manual_override": the override bonus amount.
   * Applied as the entire earned bonus total regardless of rules.
   */
  manualBonusAmount?: number;

  // ── Tier basis ───────────────────────────────────────────────────────────────
  /**
   * Resolved tier basis. Metadata only — tiered formula not yet implemented.
   * The engine includes this in warnings so the user knows their selection was
   * received even though it cannot yet be applied.
   */
  tierBasisOverride?: TierBasisOverride;

  // ── Expense cap scope ────────────────────────────────────────────────────────
  /**
   * Which expenses are eligible to count toward the expense cap.
   *
   *   "all_expenses"           — all non-absorbed expenses (default)
   *   "listed_categories_only" — only categories explicitly named in the deal
   *                              (kept for backward compat; not shown in new UI)
   *   "negotiated_adjustment"  — use negotiatedExpenseAmount as the flat expense
   *                              basis; any deal expense cap still applies on top
   *
   * Applies in the recorded expense path only (expenseMode = "recorded").
   * Manual override paths are not filtered — the user entered the total directly.
   */
  expenseCapScope: "all_expenses" | "listed_categories_only" | "negotiated_adjustment";
  /**
   * When expenseCapScope = "listed_categories_only": the category strings to
   * include in the cap calculation. Populated by the future LLM parsing path.
   * When undefined, the engine falls back to EXPENSE_CAP_LISTED_CATEGORIES_FALLBACK.
   */
  listedCategories?: string[];
  /**
   * When expenseCapScope = "negotiated_adjustment": the agreed expense amount
   * entered by the user. Used as the expense basis before cap application.
   */
  negotiatedExpenseAmount?: number;

  // ── Percentage basis ─────────────────────────────────────────────────────────
  /**
   * When present, overrides the percentage basis on a vs deal whose
   * percentage_basis_unclear flag is open (adapter defaulted to net).
   * The engine rewrites the upside type before formula dispatch.
   * ParsedDealTerms itself is not mutated.
   */
  percentageBasisOverride?: "percentage_of_gross" | "percentage_of_net";

  // ── Manual deal value overrides ──────────────────────────────────────────────
  /**
   * Overrides baseDeal.guaranteeAmount when set.
   * ParsedDealTerms is not mutated — the engine applies this locally.
   */
  manualGuaranteeAmount?: number;
  /** Overrides baseDeal.percentage when set. */
  manualPercentage?: number;
  /**
   * Overrides the expense cap from the base deal or vs upside.
   * Applied before allowed-expense computation.
   */
  manualExpenseCap?: number;
  /** Overrides the hospitality cap from the base deal or vs upside. */
  manualHospitalityCap?: number;

  // ── Warnings ─────────────────────────────────────────────────────────────────
  /**
   * Warnings produced during assumption resolution.
   * The engine prepends these to its own warnings so the full picture is visible
   * in SettlementCalculationResult.warnings.
   */
  warnings: CalculationWarning[];
};

// ─── Main entry point ─────────────────────────────────────────────────────────

/**
 * Resolves SelectedSettlementAssumptions (plus open AmbiguityFlags from
 * ParsedDealTerms) into a flat ResolvedAssumptions object ready for the
 * calculation engine.
 *
 * When `selections` is undefined or a group has no matching selection, a safe
 * deterministic default is applied. Defaults that deviate from what the user
 * might expect produce a CalculationWarning so the result is transparent.
 *
 * ParsedDealTerms is never mutated. Actuals passed here are read-only inputs
 * for computing scalar values — the engine retains ownership of raw actuals.
 */
export function resolveAssumptions(
  parsedTerms: ParsedDealTerms,
  actuals: AssumptionActuals,
  selections: SelectedSettlementAssumptions | undefined,
): ResolvedAssumptions {
  const warnings: CalculationWarning[] = [];
  const sel = selections?.selections ?? [];

  const expenseFields = resolveExpenseMode(sel, warnings);
  const compFields = resolveCompGrossMode(sel, warnings);
  const expenseCapScopeFields = resolveExpenseCapScope(sel);
  const recoupTreatments = resolveRecoupTreatments(parsedTerms, sel, warnings);
  const bonusFields = resolveBonusAssumptions(
    parsedTerms.ambiguityFlags,
    sel,
    warnings,
  );
  const tierBasisOverride = resolveTierBasis(sel);
  const percentageBasisOverride = resolvePercentageBasis(
    parsedTerms.ambiguityFlags,
    sel,
    warnings,
  );
  const manualDealValues = resolveManualDealValueOverrides(sel);

  return {
    ...expenseFields,
    ...compFields,
    ...expenseCapScopeFields,
    recoupTreatments,
    ...bonusFields,
    ...(tierBasisOverride !== undefined ? { tierBasisOverride } : {}),
    ...(percentageBasisOverride !== undefined ? { percentageBasisOverride } : {}),
    ...manualDealValues,
    warnings,
  };
}

// ─── Expense cap scope resolution ────────────────────────────────────────────

/**
 * Resolves which expenses are eligible for the expense cap.
 *
 * Default: "all_expenses" (all non-absorbed). No warning on default — this is
 * the standard path. "listed_categories_only" triggers category filtering in
 * the engine; specific categories come from the future LLM parsing path
 * (listedCategories), with a documented fallback constant for demo use.
 */
function resolveExpenseCapScope(
  sel: AssumptionSelection[],
): Pick<ResolvedAssumptions, "expenseCapScope" | "listedCategories" | "negotiatedExpenseAmount"> {
  const selection = findSelection(sel, "expense_cap_scope");
  if (!selection) return { expenseCapScope: "all_expenses" };
  switch (selection.selectedOption) {
    case "all_expenses":
      return { expenseCapScope: "all_expenses" };
    case "listed_categories_only":
      // listedCategories is not yet populated — the LLM parsing path is not
      // built. The engine will fall back to EXPENSE_CAP_LISTED_CATEGORIES_FALLBACK.
      return { expenseCapScope: "listed_categories_only" };
    case "negotiated_expense_adjustment":
      return {
        expenseCapScope: "negotiated_adjustment",
        ...(selection.manualValue != null
          ? { negotiatedExpenseAmount: selection.manualValue }
          : {}),
      };
    default:
      return { expenseCapScope: "all_expenses" };
  }
}

// ─── Expense mode resolution ──────────────────────────────────────────────────

function resolveExpenseMode(
  sel: AssumptionSelection[],
  warnings: CalculationWarning[],
): Pick<
  ResolvedAssumptions,
  "expenseMode" | "manualExpenseTotal" | "manualExpenseAdjustment"
> {
  const selection = findSelection(sel, "expense_adjustment");

  if (!selection) {
    // Default: use recorded expenses. No warning — this is the normal happy path.
    return { expenseMode: "recorded" };
  }

  switch (selection.selectedOption) {
    case "use_recorded_expenses":
      return { expenseMode: "recorded" };

    case "manual_expense_total_override": {
      if (selection.manualValue == null) {
        warnings.push({
          type: "manual_adjustment_used",
          message:
            "Expense total override was selected but no value was provided. " +
            "Falling back to recorded expenses.",
        });
        return { expenseMode: "recorded" };
      }
      return {
        expenseMode: "total_override",
        manualExpenseTotal: selection.manualValue,
      };
    }

    case "manual_expense_adjustment": {
      if (selection.manualValue == null) {
        warnings.push({
          type: "manual_adjustment_used",
          message:
            "Manual expense adjustment was selected but no value was provided. " +
            "Falling back to recorded expenses.",
        });
        return { expenseMode: "recorded" };
      }
      return {
        expenseMode: "adjustment",
        manualExpenseAdjustment: selection.manualValue,
      };
    }

    default:
      warnings.push({
        type: "open_ambiguity",
        message:
          `Unrecognised expense_adjustment option "${selection.selectedOption}". ` +
          "Falling back to recorded expenses.",
      });
      return { expenseMode: "recorded" };
  }
}

// ─── Comp gross mode resolution ───────────────────────────────────────────────

function resolveCompGrossMode(
  sel: AssumptionSelection[],
  warnings: CalculationWarning[],
): Pick<ResolvedAssumptions, "compGrossMode" | "manualCompGrossAdjustment"> {
  const selection = findSelection(sel, "comp_gross_adjustment");

  if (!selection) {
    // Default: use recorded comp flags. No warning — this is the normal path.
    return { compGrossMode: "recorded_flags" };
  }

  switch (selection.selectedOption) {
    case "use_recorded_comp_flags":
      return { compGrossMode: "recorded_flags" };

    case "exclude_all_comps_from_gross":
      return { compGrossMode: "exclude_all" };

    case "include_all_comps_at_face_value":
      return { compGrossMode: "include_all_face_value" };

    case "manual_comp_gross_adjustment": {
      if (selection.manualValue == null) {
        warnings.push({
          type: "manual_adjustment_used",
          message:
            "Manual comp gross adjustment was selected but no value was provided. " +
            "Falling back to recorded comp flags.",
        });
        return { compGrossMode: "recorded_flags" };
      }
      return {
        compGrossMode: "manual_adjustment",
        manualCompGrossAdjustment: selection.manualValue,
      };
    }

    default:
      warnings.push({
        type: "open_ambiguity",
        message:
          `Unrecognised comp_gross_adjustment option "${selection.selectedOption}". ` +
          "Falling back to recorded comp flags.",
      });
      return { compGrossMode: "recorded_flags" };
  }
}

// ─── Recoup treatment resolution ─────────────────────────────────────────────

/**
 * For all recoup rules where treatment = "unclear", look up the show-level
 * recoup_treatment assumption. All unclear recoups receive the same treatment.
 * Default on no selection: exclude + warning.
 */
function resolveRecoupTreatments(
  parsedTerms: ParsedDealTerms,
  sel: AssumptionSelection[],
  warnings: CalculationWarning[],
): Record<string, Exclude<RecoupTreatment, "unclear">> {
  const result: Record<string, Exclude<RecoupTreatment, "unclear">> = {};

  const unclearRecoups = parsedTerms.recoupRules.filter(
    (r) => r.treatment === "unclear",
  );
  if (unclearRecoups.length === 0) return result;

  const selection = findSelection(sel, "recoup_treatment");
  const resolved = resolveRecoupOption(selection, unclearRecoups.length, warnings);

  for (const recoup of unclearRecoups) {
    result[recoup.id] = resolved;
  }
  return result;
}

function resolveRecoupOption(
  selection: AssumptionSelection | undefined,
  unclearCount: number,
  warnings: CalculationWarning[],
): Exclude<RecoupTreatment, "unclear"> {
  if (!selection) {
    warnings.push({
      type: "open_ambiguity",
      message:
        `${unclearCount} recoup rule${unclearCount !== 1 ? "s have" : " has"} unclear treatment ` +
        "and no assumption was selected. Defaulting to exclude — " +
        "recoups will not be deducted from artist payment.",
    });
    return "exclude";
  }

  switch (selection.selectedOption) {
    case "exclude_recoup":
      return "exclude";
    case "include_in_expense_cap":
      return "inside_expense_cap";
    case "include_in_hospitality_cap":
      return "inside_hospitality_cap";
    case "deduct_full_recoup":
      return "deduct_full";
    default:
      warnings.push({
        type: "open_ambiguity",
        message:
          `Unrecognised recoup_treatment option "${selection.selectedOption}". ` +
          "Defaulting to exclude.",
      });
      return "exclude";
  }
}

// ─── Bonus assumption resolution ─────────────────────────────────────────────

function resolveBonusAssumptions(
  flags: AmbiguityFlag[],
  sel: AssumptionSelection[],
  warnings: CalculationWarning[],
): Pick<
  ResolvedAssumptions,
  "bonusStackingMode" | "manualBonusTotal" | "bonusBasisOverride" | "manualBonusAmount"
> {
  // ── Stacking ──────────────────────────────────────────────────────────────
  let bonusStackingMode: BonusStackingMode = "allow_stacking";
  let manualBonusTotal: number | undefined;

  const stackingSelection = findSelection(sel, "bonus_stacking");
  const hasOpenStackingFlag = flags.some(
    (f) => f.type === "bonus_stacking_unclear" && f.status === "open",
  );

  if (stackingSelection) {
    switch (stackingSelection.selectedOption) {
      case "allow_stacking":
        bonusStackingMode = "allow_stacking";
        break;
      case "highest_bonus_only":
        bonusStackingMode = "highest_only";
        break;
      case "manual_bonus_total": {
        if (stackingSelection.manualValue == null) {
          warnings.push({
            type: "manual_adjustment_used",
            message:
              "Manual bonus total was selected but no value was provided. " +
              "Falling back to allow stacking.",
          });
        } else {
          bonusStackingMode = "manual_total";
          manualBonusTotal = stackingSelection.manualValue;
        }
        break;
      }
      default:
        warnings.push({
          type: "open_ambiguity",
          message:
            `Unrecognised bonus_stacking option "${stackingSelection.selectedOption}". ` +
            "Falling back to allow stacking.",
        });
    }
  } else if (hasOpenStackingFlag) {
    // Open stacking ambiguity with no selection → default + warn.
    warnings.push({
      type: "open_ambiguity",
      message:
        "Bonus stacking is unclear and no assumption was selected. " +
        "Defaulting to allow stacking — all earned bonuses will be summed.",
    });
    // bonusStackingMode stays "allow_stacking"
  }
  // No flag and no selection → allow_stacking silently (normal case).

  // ── Basis ─────────────────────────────────────────────────────────────────
  let bonusBasisOverride: BonusBasisOverride | undefined;
  let manualBonusAmount: number | undefined;

  const basisSelection = findSelection(sel, "bonus_basis");
  const hasOpenBasisFlag = flags.some(
    (f) =>
      (f.type === "bonus_basis_unclear" || f.type === "bonus_earned_status_unclear") &&
      f.status === "open",
  );

  if (basisSelection) {
    switch (basisSelection.selectedOption) {
      case "use_gross_basis":
        bonusBasisOverride = "gross";
        break;
      case "use_net_basis":
        bonusBasisOverride = "net";
        break;
      case "use_paid_attendance":
        bonusBasisOverride = "paid_attendance";
        break;
      case "use_full_capacity":
        bonusBasisOverride = "full_capacity";
        break;
      case "manual_bonus_override": {
        if (basisSelection.manualValue == null) {
          warnings.push({
            type: "manual_adjustment_used",
            message:
              "Manual bonus override was selected but no value was provided. " +
              "Falling back to per-rule evaluation.",
          });
        } else {
          bonusBasisOverride = "manual_override";
          manualBonusAmount = basisSelection.manualValue;
        }
        break;
      }
      default:
        warnings.push({
          type: "open_ambiguity",
          message:
            `Unrecognised bonus_basis option "${basisSelection.selectedOption}". ` +
            "Falling back to per-rule evaluation.",
        });
    }
  } else if (hasOpenBasisFlag) {
    warnings.push({
      type: "open_ambiguity",
      message:
        "Bonus basis is unclear and no assumption was selected. " +
        "Each bonus rule will be evaluated using its natural basis.",
    });
  }

  return {
    bonusStackingMode,
    ...(manualBonusTotal !== undefined ? { manualBonusTotal } : {}),
    ...(bonusBasisOverride !== undefined ? { bonusBasisOverride } : {}),
    ...(manualBonusAmount !== undefined ? { manualBonusAmount } : {}),
  };
}

// ─── Tier basis resolution ────────────────────────────────────────────────────

/**
 * Resolves the user's tier basis selection. Metadata only — tiered formula
 * functions are not yet implemented. The engine records this in a warning.
 */
function resolveTierBasis(
  sel: AssumptionSelection[],
): TierBasisOverride | undefined {
  const selection = findSelection(sel, "tier_basis");
  if (!selection) return undefined;

  switch (selection.selectedOption) {
    case "tier_by_gross":
      return "gross";
    case "tier_by_net":
      return "net";
    case "tier_by_paid_attendance":
      return "paid_attendance";
    case "tier_by_capacity_pct":
      return "capacity_pct";
    default:
      return undefined;
  }
}

// ─── Percentage basis resolution ──────────────────────────────────────────────

function resolvePercentageBasis(
  flags: AmbiguityFlag[],
  sel: AssumptionSelection[],
  warnings: CalculationWarning[],
): "percentage_of_gross" | "percentage_of_net" | undefined {
  const selection = findSelection(sel, "percentage_basis");
  const hasOpenFlag = flags.some(
    (f) => f.type === "percentage_basis_unclear" && f.status === "open",
  );

  if (!selection) {
    if (hasOpenFlag) {
      warnings.push({
        type: "open_ambiguity",
        message:
          "Percentage basis is unclear and no assumption was selected. " +
          "The deal's parsed basis will be used as-is.",
      });
    }
    return undefined;
  }

  switch (selection.selectedOption) {
    case "percentage_of_gross":
      return "percentage_of_gross";
    case "percentage_of_net":
      return "percentage_of_net";
    default:
      warnings.push({
        type: "open_ambiguity",
        message:
          `Unrecognised percentage_basis option "${selection.selectedOption}". ` +
          "Using the deal's parsed basis.",
      });
      return undefined;
  }
}

// ─── Manual deal value overrides ──────────────────────────────────────────────

/**
 * Multiple manual_deal_value_override selections can coexist (e.g. both a
 * manual percentage and a manual expense cap from different open flags).
 * All matching selections are collected rather than using findSelection().
 */
function resolveManualDealValueOverrides(
  sel: AssumptionSelection[],
): Pick<
  ResolvedAssumptions,
  | "manualGuaranteeAmount"
  | "manualPercentage"
  | "manualExpenseCap"
  | "manualHospitalityCap"
> {
  const result: Pick<
    ResolvedAssumptions,
    | "manualGuaranteeAmount"
    | "manualPercentage"
    | "manualExpenseCap"
    | "manualHospitalityCap"
  > = {};

  const overrides = sel.filter(
    (s) => s.assumptionGroup === "manual_deal_value_override",
  );

  for (const s of overrides) {
    if (s.manualValue == null) continue;
    switch (s.selectedOption) {
      case "manual_guarantee_amount":
        result.manualGuaranteeAmount = s.manualValue;
        break;
      case "manual_percentage":
        result.manualPercentage = s.manualValue;
        break;
      case "manual_expense_cap":
        result.manualExpenseCap = s.manualValue;
        break;
      case "manual_hospitality_cap":
        result.manualHospitalityCap = s.manualValue;
        break;
    }
  }

  return result;
}

// ─── Engine-facing scalar helpers ────────────────────────────────────────────

/**
 * Computes the pre-cap expense base, applying the resolved expense mode.
 *
 * Used by calculator.ts in place of its internal filter when assumptions are
 * present and expenseMode ≠ "recorded". Note that cap application (expenseCap,
 * hospitalityCap) happens downstream in the engine's computeAllowedExpenses
 * path — this function returns the pre-cap base only.
 *
 * When expenseMode = "total_override", hospitality cap is NOT applied because
 * the user has replaced the total explicitly. When expenseMode = "adjustment",
 * the signed delta is applied to the recorded total; hospitality cap IS still
 * applied by the engine since the recorded line structure is still in use.
 *
 * Returns:
 *   resolvedBase  — pre-cap expense total to feed into cap logic
 *   note          — human-readable explanation for the calculation step
 */
export function computeResolvedExpenseBase(
  expenses: Expense[],
  resolved: ResolvedAssumptions,
): { resolvedBase: number; note: string | undefined } {
  const recordedTotal = expenses
    .filter((e) => !e.absorbedByVenue)
    .reduce((s, e) => s + e.amount, 0);

  switch (resolved.expenseMode) {
    case "recorded":
      return { resolvedBase: recordedTotal, note: undefined };

    case "total_override": {
      const total = resolved.manualExpenseTotal ?? recordedTotal;
      return {
        resolvedBase: total,
        note: `Manual expense total: $${total.toLocaleString("en-US")} (recorded was $${recordedTotal.toLocaleString("en-US")})`,
      };
    }

    case "adjustment": {
      const adj = resolved.manualExpenseAdjustment ?? 0;
      const total = recordedTotal + adj;
      const sign = adj >= 0 ? "+" : "−";
      return {
        resolvedBase: total,
        note:
          `Manual expense adjustment: $${recordedTotal.toLocaleString("en-US")} ` +
          `${sign} $${Math.abs(adj).toLocaleString("en-US")} = $${total.toLocaleString("en-US")}`,
      };
    }
  }
}

/**
 * Computes the comp gross adjustment, applying the resolved comp gross mode.
 *
 * Used by calculator.ts in place of its internal computeCompGrossAdjustment()
 * when assumptions are present.
 *
 * The returned value is added directly to grossRaw before fees are deducted.
 */
export function computeResolvedCompGrossAdjustment(
  comps: Comp[] | undefined,
  resolved: ResolvedAssumptions,
): number {
  if (!comps || comps.length === 0) return 0;

  switch (resolved.compGrossMode) {
    case "recorded_flags":
      return comps
        .filter((c) => c.countsTowardGross)
        .reduce((s, c) => s + c.count * c.faceValue, 0);

    case "exclude_all":
      return 0;

    case "include_all_face_value":
      return comps.reduce((s, c) => s + c.count * c.faceValue, 0);

    case "manual_adjustment":
      return resolved.manualCompGrossAdjustment ?? 0;
  }
}

/**
 * Applies bonus stacking mode to a list of earned bonuses, returning the
 * final bonus total to add to artist payment.
 *
 * Used by calculator.ts after its bonus evaluation loop. The evaluation loop
 * determines which bonuses triggered; this function determines how they combine.
 *
 * If bonusBasisOverride = "manual_override" and manualBonusAmount is set,
 * that value is returned unconditionally, bypassing the `earned` list.
 *
 * @param earned   — bonuses that passed their threshold check
 * @param resolved — resolved assumptions from resolveAssumptions()
 */
export function applyBonusResolution(
  earned: { label: string; amount: number; reason: string }[],
  resolved: ResolvedAssumptions,
): number {
  // Manual override: bypass stacking and threshold evaluation entirely.
  if (
    resolved.bonusBasisOverride === "manual_override" &&
    resolved.manualBonusAmount !== undefined
  ) {
    return resolved.manualBonusAmount;
  }

  if (resolved.bonusStackingMode === "manual_total") {
    return resolved.manualBonusTotal ?? 0;
  }

  if (earned.length === 0) return 0;

  switch (resolved.bonusStackingMode) {
    case "allow_stacking":
      return earned.reduce((s, b) => s + b.amount, 0);

    case "highest_only":
      return Math.max(...earned.map((b) => b.amount));
  }
}

// ─── Private helpers ──────────────────────────────────────────────────────────

/** Returns the first selection matching the given assumption group, or undefined. */
function findSelection(
  sel: AssumptionSelection[],
  group: AssumptionGroupType,
): AssumptionSelection | undefined {
  return sel.find((s) => s.assumptionGroup === group);
}
