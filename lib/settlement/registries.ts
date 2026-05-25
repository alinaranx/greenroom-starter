/**
 * Greenroom Settlement Generalization Layer — Deterministic Registries
 *
 * Step 1 of the Greenroom Generalization Spec v1.
 *
 * Registries encode stable product taxonomy: deal types, formula keys,
 * bonus rule types, formula adjustment types, recoup treatments, ambiguity
 * types, assumption options, and risk display metadata.
 *
 * Registry objects are plain const records — no runtime logic. Formula
 * functions, bonus evaluators, and formula adjustment appliers are not
 * implemented here; their keys are recorded as strings for Step 2+.
 *
 * Product rules enforced here:
 *   - No hardcoded artist names, show IDs, agent names, or agency names.
 *   - No one-off case logic (e.g. no Coastal Spell special handling).
 *   - Ambiguity flags and settlement risks are display structures, not
 *     calculation inputs.
 *   - Tier ratchets and walkout pot are formula adjustments, not bonuses.
 */

import type {
  DealType,
  FormulaKey,
  BonusRuleType,
  FormulaAdjustmentType,
  RecoupTreatment,
  AmbiguityType,
  AmbiguityAffectedArea,
  AmbiguitySeverity,
  AssumptionGroupType,
  AssumptionOption,
} from "./types";

// ─── Deal Type Registry ───────────────────────────────────────────────────────

export type DealTypeMeta = {
  label: string;
  requiredFields: readonly string[];
  optionalFields?: readonly string[];
  /**
   * The top-level formula dispatcher key for this deal type.
   * Vs deals use `calculateVs`, which internally dispatches to the
   * appropriate `vs_*` sub-formula based on `upside.type`.
   */
  formulaKey: FormulaKey;
};

/**
 * Stable registry of the five Greenroom deal types.
 * `requiredFields` and `optionalFields` refer to fields in the ParsedDealTerms
 * `baseDeal` shape — used for validation before calculation.
 */
export const DEAL_TYPE_REGISTRY: Record<DealType, DealTypeMeta> = {
  flat: {
    label: "Flat guarantee",
    requiredFields: ["guaranteeAmount"],
    formulaKey: "calculateFlat",
  },
  percentage_of_gross: {
    label: "Percentage of gross",
    requiredFields: ["percentage"],
    formulaKey: "calculatePercentageOfGross",
  },
  percentage_of_net: {
    label: "Percentage of net",
    requiredFields: ["percentage"],
    optionalFields: ["expenseCap", "hospitalityCap"],
    formulaKey: "calculatePercentageOfNet",
  },
  vs: {
    label: "Guarantee vs percentage",
    requiredFields: ["guaranteeAmount", "upside"],
    formulaKey: "calculateVs",
  },
  door: {
    label: "Door deal",
    requiredFields: [],
    optionalFields: ["expenseCap", "hospitalityCap"],
    formulaKey: "calculateDoor",
  },
} as const;

// ─── Formula Registry (metadata only) ────────────────────────────────────────

export type FormulaMeta = {
  key: FormulaKey;
  label: string;
  /** Plain-English description of the formula used in UI and calculation steps. */
  description: string;
  /** True once the formula function is implemented in the engine (Step 2+). */
  implemented: boolean;
};

/**
 * Metadata for all formula variants. Function implementations are not
 * attached here — they will be wired in the Step 2 engine refactor.
 *
 * The `vs_*` entries are sub-dispatches from `calculateVs` based on upside.type.
 */
export const FORMULA_REGISTRY_META: Record<FormulaKey, FormulaMeta> = {
  calculateFlat: {
    key: "calculateFlat",
    label: "Flat guarantee",
    description:
      "artist_payment = guarantee_amount + earned_bonus_total - recoup_total",
    implemented: false,
  },
  calculatePercentageOfGross: {
    key: "calculatePercentageOfGross",
    label: "Percentage of gross",
    description:
      "artist_payment = gross_basis × percentage + earned_bonus_total - recoup_total",
    implemented: false,
  },
  calculatePercentageOfNet: {
    key: "calculatePercentageOfNet",
    label: "Percentage of net",
    description:
      "net_basis = gross_basis - fees - allowed_expenses; artist_payment = max(0, net_basis × percentage) + earned_bonus_total - recoup_total",
    implemented: false,
  },
  calculateVs: {
    key: "calculateVs",
    label: "Guarantee vs percentage (dispatcher)",
    description:
      "Dispatches to vs_percentage_of_net, vs_percentage_of_gross, vs_tiered_percentage_of_net, vs_tiered_percentage_of_gross, or walkout_pot based on upside.type.",
    implemented: false,
  },
  calculateVsPercentageOfNet: {
    key: "calculateVsPercentageOfNet",
    label: "Vs: percentage of net",
    description:
      "net_basis = gross_basis - fees - allowed_expenses; percentage_payout = max(0, net_basis × percentage); base_payment = max(guarantee_amount, percentage_payout); artist_payment = base_payment + earned_bonus_total - recoup_total",
    implemented: false,
  },
  calculateVsPercentageOfGross: {
    key: "calculateVsPercentageOfGross",
    label: "Vs: percentage of gross",
    description:
      "percentage_payout = gross_basis × percentage; base_payment = max(guarantee_amount, percentage_payout); artist_payment = base_payment + earned_bonus_total - recoup_total",
    implemented: false,
  },
  calculateVsTieredPercentageOfNet: {
    key: "calculateVsTieredPercentageOfNet",
    label: "Vs: tiered percentage of net",
    description:
      "net_basis = gross_basis - fees - allowed_expenses; percentage_payout = applyTieredPercentage(net_basis, tiers); base_payment = max(guarantee_amount, percentage_payout); artist_payment = base_payment + earned_bonus_total - recoup_total",
    implemented: false,
  },
  calculateVsTieredPercentageOfGross: {
    key: "calculateVsTieredPercentageOfGross",
    label: "Vs: tiered percentage of gross",
    description:
      "percentage_payout = applyTieredPercentage(gross_basis, tiers); base_payment = max(guarantee_amount, percentage_payout); artist_payment = base_payment + earned_bonus_total - recoup_total",
    implemented: false,
  },
  calculateDoor: {
    key: "calculateDoor",
    label: "Door deal",
    description:
      "artist_payment = max(0, gross_basis - allowed_expenses) + earned_bonus_total - recoup_total",
    implemented: false,
  },
} as const;

// ─── Bonus Rule Registry (metadata only) ─────────────────────────────────────

export type BonusRuleMeta = {
  type: BonusRuleType;
  label: string;
  /** Key of the evaluator function — not yet implemented; recorded for Step 2+. */
  evaluatorKey: string;
};

export const BONUS_RULE_REGISTRY: Record<BonusRuleType, BonusRuleMeta> = {
  gross_threshold_bonus: {
    type: "gross_threshold_bonus",
    label: "Gross threshold bonus",
    evaluatorKey: "evaluateGrossThresholdBonus",
  },
  net_threshold_bonus: {
    type: "net_threshold_bonus",
    label: "Net threshold bonus",
    evaluatorKey: "evaluateNetThresholdBonus",
  },
  attendance_threshold_bonus: {
    type: "attendance_threshold_bonus",
    label: "Attendance threshold bonus",
    evaluatorKey: "evaluateAttendanceThresholdBonus",
  },
  capacity_threshold_bonus: {
    type: "capacity_threshold_bonus",
    label: "Capacity threshold bonus",
    evaluatorKey: "evaluateCapacityThresholdBonus",
  },
  sellout_bonus: {
    type: "sellout_bonus",
    label: "Sellout bonus",
    evaluatorKey: "evaluateSelloutBonus",
  },
} as const;

// ─── Formula Adjustment Registry (metadata only) ──────────────────────────────

export type FormulaAdjustmentMeta = {
  type: FormulaAdjustmentType;
  label: string;
  /** Key of the applier function — not yet implemented; recorded for Step 2+. */
  applierKey: string;
  /**
   * Whether this adjustment is supported by the calculation engine.
   * Unsupported adjustments must produce a `formula_adjustment_unsupported`
   * CalculationWarning rather than being silently ignored.
   */
  implemented: boolean;
};

export const FORMULA_ADJUSTMENT_REGISTRY: Record<
  FormulaAdjustmentType,
  FormulaAdjustmentMeta
> = {
  tier_ratchet: {
    type: "tier_ratchet",
    label: "Tier ratchet",
    applierKey: "applyTierRatchet",
    implemented: false,
  },
  walkout_pot: {
    type: "walkout_pot",
    label: "Walkout pot",
    applierKey: "applyWalkoutPot",
    implemented: false,
  },
  percentage_escalator: {
    type: "percentage_escalator",
    label: "Percentage escalator",
    applierKey: "applyPercentageEscalator",
    implemented: false,
  },
} as const;

// ─── Recoup Treatment Registry (metadata only) ────────────────────────────────

export type RecoupTreatmentMeta = {
  treatment: Exclude<RecoupTreatment, "unclear">;
  label: string;
  description: string;
  /** Key of the recoup calculator function — not yet implemented; recorded for Step 2+. */
  calculatorKey: string;
};

/**
 * The four concrete recoup treatments. `unclear` is a ParsedDealTerms state,
 * not a calculation treatment — it requires assumption resolution first.
 */
export const RECOUP_TREATMENT_REGISTRY: Record<
  Exclude<RecoupTreatment, "unclear">,
  RecoupTreatmentMeta
> = {
  deduct_full: {
    treatment: "deduct_full",
    label: "Deduct full",
    description: "Full recoup amount deducted from artist payment after base calculation.",
    calculatorKey: "calculateDeductFullRecoup",
  },
  inside_expense_cap: {
    treatment: "inside_expense_cap",
    label: "Inside expense cap",
    description:
      "Recoup treated as an allowed expense subject to the deal's expense cap.",
    calculatorKey: "calculateRecoupInsideExpenseCap",
  },
  inside_hospitality_cap: {
    treatment: "inside_hospitality_cap",
    label: "Inside hospitality cap",
    description:
      "Recoup treated as hospitality spend subject to the deal's hospitality cap.",
    calculatorKey: "calculateRecoupInsideHospitalityCap",
  },
  exclude: {
    treatment: "exclude",
    label: "Exclude",
    description: "Recoup is not deducted in this calculation.",
    calculatorKey: "calculateExcludeRecoup",
  },
} as const;

// ─── Ambiguity Type Registry ──────────────────────────────────────────────────

export type AmbiguityTypeMeta = {
  type: AmbiguityType;
  label: string;
  affectedArea: AmbiguityAffectedArea;
  defaultSeverity: AmbiguitySeverity;
  /**
   * When set, a flag of this type should present assumption options from this
   * group in Module 3. Null means the flag is display-only with no assumption.
   */
  assumptionGroup: AssumptionGroupType | null;
};

export const AMBIGUITY_TYPE_REGISTRY: Record<AmbiguityType, AmbiguityTypeMeta> =
  {
    // ── Base deal ──
    deal_type_conflict: {
      type: "deal_type_conflict",
      label: "Deal type conflict",
      affectedArea: "base_deal",
      defaultSeverity: "high",
      assumptionGroup: null,
    },
    percentage_basis_unclear: {
      type: "percentage_basis_unclear",
      label: "Percentage basis unclear",
      affectedArea: "base_deal",
      defaultSeverity: "high",
      assumptionGroup: "percentage_basis",
    },
    percentage_value_conflict: {
      type: "percentage_value_conflict",
      label: "Percentage value conflict",
      affectedArea: "base_deal",
      defaultSeverity: "high",
      assumptionGroup: "manual_deal_value_override",
    },
    guarantee_amount_conflict: {
      type: "guarantee_amount_conflict",
      label: "Guarantee amount conflict",
      affectedArea: "base_deal",
      defaultSeverity: "high",
      assumptionGroup: "manual_deal_value_override",
    },
    expense_cap_unclear: {
      type: "expense_cap_unclear",
      label: "Expense cap unclear",
      affectedArea: "base_deal",
      defaultSeverity: "medium",
      assumptionGroup: "manual_deal_value_override",
    },
    hospitality_cap_unclear: {
      type: "hospitality_cap_unclear",
      label: "Hospitality cap unclear",
      affectedArea: "base_deal",
      defaultSeverity: "medium",
      assumptionGroup: "manual_deal_value_override",
    },
    missing_required_deal_value: {
      type: "missing_required_deal_value",
      label: "Missing required deal value",
      affectedArea: "base_deal",
      defaultSeverity: "high",
      // Display-only: the calculator blocks at step 2 on this flag before any
      // manual overrides (step 4) are applied, so offering override options is
      // misleading. Re-parse or source clarification required.
      assumptionGroup: null,
    },

    // ── Bonus ──
    bonus_threshold_unclear: {
      type: "bonus_threshold_unclear",
      label: "Bonus threshold unclear",
      affectedArea: "bonus",
      defaultSeverity: "medium",
      // Maps to bonus_basis so the user can supply a manual_bonus_override.
      // The UI filters to show only manual_bonus_override for this flag type.
      assumptionGroup: "bonus_basis",
    },
    bonus_basis_unclear: {
      type: "bonus_basis_unclear",
      label: "Bonus basis unclear",
      affectedArea: "bonus",
      defaultSeverity: "medium",
      assumptionGroup: "bonus_basis",
    },
    bonus_stacking_unclear: {
      type: "bonus_stacking_unclear",
      label: "Bonus stacking unclear",
      affectedArea: "bonus",
      defaultSeverity: "low",
      assumptionGroup: "bonus_stacking",
    },
    bonus_earned_status_unclear: {
      type: "bonus_earned_status_unclear",
      label: "Bonus earned status unclear",
      affectedArea: "bonus",
      defaultSeverity: "medium",
      assumptionGroup: "bonus_basis",
    },

    // ── Formula adjustment ──
    formula_adjustment_unsupported: {
      type: "formula_adjustment_unsupported",
      label: "Formula adjustment not supported",
      affectedArea: "unsupported_formula",
      defaultSeverity: "high",
      assumptionGroup: null,
    },
    tier_basis_unclear: {
      type: "tier_basis_unclear",
      label: "Tier basis unclear",
      affectedArea: "formula_adjustment",
      defaultSeverity: "medium",
      // Display-only: tiered formulas are unsupported, so any tier_basis selection
      // is metadata only (never read by the calculator). No assumption group.
      assumptionGroup: null,
    },

    // ── Recoup ──
    recoup_treatment_unclear: {
      type: "recoup_treatment_unclear",
      label: "Recoup treatment unclear",
      affectedArea: "recoup",
      defaultSeverity: "high",
      assumptionGroup: "recoup_treatment",
    },
    recoup_amount_unclear: {
      type: "recoup_amount_unclear",
      label: "Recoup amount unclear",
      affectedArea: "recoup",
      defaultSeverity: "high",
      // Display-only: no manual_recoup_amount path exists in the calculator.
      // The recoup is excluded from the calculation (default exclude treatment).
      // Re-parse or source clarification required to resolve.
      assumptionGroup: null,
    },

    // ── Actuals treatment ──
    expense_total_treatment_unclear: {
      type: "expense_total_treatment_unclear",
      label: "Expense treatment unclear",
      affectedArea: "expenses",
      defaultSeverity: "medium",
      assumptionGroup: "expense_adjustment",
    },
    expense_cap_scope_unclear: {
      type: "expense_cap_scope_unclear",
      label: "Expense cap scope unclear",
      affectedArea: "expenses",
      defaultSeverity: "medium",
      assumptionGroup: "expense_cap_scope",
    },
    comp_gross_treatment_unclear: {
      type: "comp_gross_treatment_unclear",
      label: "Comp gross treatment unclear",
      affectedArea: "comps",
      defaultSeverity: "medium",
      assumptionGroup: "comp_gross_adjustment",
    },

    // ── Source conflict ──
    source_terms_conflict: {
      type: "source_terms_conflict",
      label: "Source terms conflict",
      affectedArea: "source_conflict",
      defaultSeverity: "high",
      assumptionGroup: null,
    },
  } as const;

// ─── Assumption Registry ──────────────────────────────────────────────────────

/**
 * The deterministic option list for each assumption group.
 * Module 3 renders these options for any open ambiguity flag whose
 * `assumptionGroup` matches the key.
 *
 * Option `id` values are stable keys referenced by AssumptionSelection.selectedOption.
 * They must not be changed without a migration.
 */
export const ASSUMPTION_REGISTRY: Record<
  AssumptionGroupType,
  AssumptionOption[]
> = {
  recoup_treatment: [
    {
      id: "exclude_recoup",
      label: "Exclude recoup",
      calculationEffect: "Recoup is not deducted from artist payment.",
    },
    {
      id: "include_in_expense_cap",
      label: "Include in expense cap",
      calculationEffect:
        "Recoup is treated as an allowed expense subject to the expense cap.",
    },
    {
      id: "include_in_hospitality_cap",
      label: "Include in hospitality cap",
      calculationEffect:
        "Recoup is treated as hospitality spend subject to the hospitality cap.",
    },
    {
      id: "deduct_full_recoup",
      label: "Deduct full recoup",
      calculationEffect: "Full recoup amount is deducted from artist payment.",
    },
    {
      /**
       * PLACEHOLDER — not yet implemented. Hidden from UI.
       * Reserves the option ID for a future negotiated custom recoup amount.
       * No resolver logic, no calculator integration.
       * Do not remove — preserves the ID for future migration.
       */
      id: "custom_recoup_amount",
      label: "Negotiated adjustment",
      requiresManualValue: true,
      calculationEffect: "PLACEHOLDER — not yet implemented.",
      hidden: true,
    },
  ],

  expense_adjustment: [
    {
      id: "use_recorded_expenses",
      label: "Use recorded expenses",
      calculationEffect:
        "Use existing expenses where absorbedByVenue = false.",
    },
    {
      id: "manual_expense_total_override",
      label: "Manual expense total override",
      requiresManualValue: true,
      calculationEffect:
        "Replace the allowed expense total with the entered value.",
    },
    {
      id: "manual_expense_adjustment",
      label: "Manual expense adjustment",
      requiresManualValue: true,
      calculationEffect:
        "Add or subtract the entered value from recorded allowed expenses.",
    },
  ],

  comp_gross_adjustment: [
    {
      id: "use_recorded_comp_flags",
      label: "Use recorded comp flags",
      calculationEffect:
        "Include only comps where countsTowardGross = true at face value.",
    },
    {
      id: "exclude_all_comps_from_gross",
      label: "Exclude all comps from gross",
      calculationEffect: "Comp gross adjustment = 0.",
    },
    {
      id: "include_all_comps_at_face_value",
      label: "Include all comps at face value",
      calculationEffect:
        "gross_basis += sum(comp.count × comp.faceValue) for all comp rows.",
    },
    {
      id: "manual_comp_gross_adjustment",
      label: "Manual comp gross adjustment",
      requiresManualValue: true,
      calculationEffect: "gross_basis += the entered value.",
    },
  ],

  bonus_basis: [
    {
      id: "use_gross_basis",
      label: "Evaluate against gross",
      calculationEffect: "Bonus threshold is evaluated using gross_basis.",
    },
    {
      id: "use_net_basis",
      label: "Evaluate against net",
      calculationEffect: "Bonus threshold is evaluated using net_basis.",
    },
    {
      id: "use_paid_attendance",
      label: "Evaluate against paid attendance",
      calculationEffect:
        "Capacity or attendance threshold uses paid tickets sold.",
    },
    {
      id: "use_full_capacity",
      label: "Evaluate against full capacity",
      calculationEffect: "Capacity threshold uses venue capacity.",
    },
    {
      id: "manual_bonus_override",
      label: "Manual bonus override",
      requiresManualValue: true,
      calculationEffect: "Replace earned bonus amount with the entered value.",
    },
  ],

  bonus_stacking: [
    {
      id: "allow_stacking",
      label: "Allow stacking",
      calculationEffect:
        "Multiple earned bonuses are added together.",
    },
    {
      id: "highest_bonus_only",
      label: "Highest bonus only",
      calculationEffect: "Only the highest earned bonus is applied.",
    },
    {
      id: "manual_bonus_total",
      label: "Manual bonus total",
      requiresManualValue: true,
      calculationEffect:
        "Replace total earned bonus with the entered amount.",
    },
  ],

  tier_basis: [
    {
      id: "tier_by_gross",
      label: "Tier by gross",
      calculationEffect:
        "Tier thresholds are evaluated against gross_basis.",
    },
    {
      id: "tier_by_net",
      label: "Tier by net",
      calculationEffect:
        "Tier thresholds are evaluated against net_basis.",
    },
    {
      id: "tier_by_paid_attendance",
      label: "Tier by paid attendance",
      calculationEffect:
        "Tier thresholds are evaluated against paid tickets sold.",
    },
    {
      id: "tier_by_capacity_pct",
      label: "Tier by capacity percentage",
      calculationEffect:
        "Tier thresholds are evaluated against paid tickets / venue capacity.",
    },
  ],

  percentage_basis: [
    {
      id: "percentage_of_gross",
      label: "Percentage of gross",
      calculationEffect: "Percentage payout uses gross_basis.",
    },
    {
      id: "percentage_of_net",
      label: "Percentage of net",
      calculationEffect:
        "Percentage payout uses net_basis after fees and allowed expenses.",
    },
  ],

  manual_deal_value_override: [
    {
      id: "manual_guarantee_amount",
      label: "Manual guarantee amount",
      requiresManualValue: true,
      calculationEffect: "Replace parsed guarantee_amount with the entered value.",
    },
    {
      id: "manual_percentage",
      label: "Manual percentage",
      requiresManualValue: true,
      calculationEffect: "Replace parsed percentage with the entered value.",
    },
    {
      id: "manual_expense_cap",
      label: "Manual expense cap",
      requiresManualValue: true,
      calculationEffect: "Replace parsed expense_cap with the entered value.",
    },
    {
      id: "manual_hospitality_cap",
      label: "Manual hospitality cap",
      requiresManualValue: true,
      calculationEffect: "Replace parsed hospitality_cap with the entered value.",
    },
  ],

  expense_cap_scope: [
    {
      id: "all_expenses",
      label: "All pass-through expenses",
      calculationEffect:
        "All non-absorbed expenses are included in the expense cap calculation.",
    },
    {
      id: "negotiated_expense_adjustment",
      label: "Negotiated adjustment",
      requiresManualValue: true,
      calculationEffect:
        "Use the entered amount as the agreed expense total. Any deal expense cap is still applied on top.",
    },
  ],
} as const;

// ─── Risk Display Registry ────────────────────────────────────────────────────

export type RiskDisplayEntry = {
  title: string;
  affectedArea: string;
  defaultSeverity: AmbiguitySeverity;
};

/**
 * Deterministic display metadata for ambiguity types that have a risk-display
 * presence in Module 2 and Module 4.
 *
 * LLM may generate `evidence` text, but titles, categories, and severity must
 * come from this registry — not be freely generated.
 *
 * Not all ambiguity types appear here; types that are informational only
 * (e.g. `source_terms_conflict`) are rendered by the UI using
 * AMBIGUITY_TYPE_REGISTRY labels directly.
 */
export const RISK_DISPLAY_REGISTRY: Partial<
  Record<AmbiguityType, RiskDisplayEntry>
> = {
  recoup_treatment_unclear: {
    title: "Recoup treatment unclear",
    affectedArea: "Recoup",
    defaultSeverity: "high",
  },
  recoup_amount_unclear: {
    title: "Recoup amount unclear",
    affectedArea: "Recoup",
    defaultSeverity: "high",
  },
  bonus_basis_unclear: {
    title: "Bonus basis unclear",
    affectedArea: "Bonus",
    defaultSeverity: "medium",
  },
  bonus_stacking_unclear: {
    title: "Bonus stacking unclear",
    affectedArea: "Bonus",
    defaultSeverity: "low",
  },
  formula_adjustment_unsupported: {
    title: "Formula adjustment not supported",
    affectedArea: "Formula",
    defaultSeverity: "high",
  },
  expense_total_treatment_unclear: {
    title: "Expense treatment unclear",
    affectedArea: "Expenses",
    defaultSeverity: "medium",
  },
  expense_cap_scope_unclear: {
    title: "Expense cap scope unclear",
    affectedArea: "Expenses",
    defaultSeverity: "medium",
  },
  comp_gross_treatment_unclear: {
    title: "Comp gross treatment unclear",
    affectedArea: "Comps",
    defaultSeverity: "medium",
  },
  deal_type_conflict: {
    title: "Deal type conflict",
    affectedArea: "Deal terms",
    defaultSeverity: "high",
  },
  percentage_value_conflict: {
    title: "Percentage conflict",
    affectedArea: "Deal terms",
    defaultSeverity: "high",
  },
  guarantee_amount_conflict: {
    title: "Guarantee amount conflict",
    affectedArea: "Deal terms",
    defaultSeverity: "high",
  },
  source_terms_conflict: {
    title: "Source terms conflict",
    affectedArea: "Sources",
    defaultSeverity: "high",
  },
  tier_basis_unclear: {
    title: "Tier basis unclear",
    affectedArea: "Formula",
    defaultSeverity: "medium",
  },
  missing_required_deal_value: {
    title: "Missing required deal value",
    affectedArea: "Deal terms",
    defaultSeverity: "high",
  },
} as const;
