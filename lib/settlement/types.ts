/**
 * Greenroom Settlement Generalization Layer — Domain Types
 *
 * Step 1 of the Greenroom Generalization Spec v1.
 *
 * These types define the full data model for structured deal parsing,
 * assumption selection, and calculation results. They are the input/output
 * contracts for the LLM parsing layer (Module 1), assumption UI (Module 3),
 * and the forthcoming formula-registry calculation engine.
 *
 * Scope constraints for Step 1:
 *   - No runtime logic. Types and type-level constants only.
 *   - Does not replace or wrap db/schema.ts types.
 *   - Actuals (TicketSale, Expense, Comp) remain in db/schema.ts and are
 *     referenced by name here but not redefined.
 *   - `lib/dealMath.ts` is not touched.
 */

// ─── Source types ────────────────────────────────────────────────────────────

/** The source_type values accepted by Module 1 intake. */
export type DealSourceType =
  | "email"
  | "pdf"
  | "internal_note"
  | "agent_note"
  | "venue_note"
  | "other";

/**
 * A raw or semi-structured intake document fed to the LLM parser.
 * Not directly used by the calculation engine — only as evidence for
 * parsed terms and ambiguity flags.
 */
export type DealSource = {
  id: string;
  showId: string;
  sourceType: DealSourceType;
  title?: string;
  rawText: string;
  sourceDate?: string;
  createdAt: string;
};

/**
 * A pointer from a parsed object back to the DealSource that supports it.
 * Used in AmbiguityFlag.sourceRefs, RecoupRule.sourceRefs, etc.
 */
export type SourceRef = {
  sourceId: string;
  /** The verbatim excerpt from the source that supports the parsed value. */
  excerpt?: string;
};

// ─── Tier rule (shared by VsUpside and FormulaAdjustmentRule) ────────────────

/**
 * A single tier in a tiered-percentage structure.
 * `from` is inclusive; `to` is exclusive (null means open-ended upper bound).
 * `percentage` is a decimal fraction, e.g. 0.85 for 85%.
 */
export type TierRule = {
  from: number;
  to: number | null;
  percentage: number;
};

// ─── Base deal ───────────────────────────────────────────────────────────────

/**
 * The five deal types recognized by Greenroom.
 * Mirrors the `dealType` column enum in db/schema.ts.
 */
export type DealType =
  | "flat"
  | "percentage_of_gross"
  | "percentage_of_net"
  | "vs"
  | "door";

export type FlatDeal = {
  dealType: "flat";
  guaranteeAmount: number;
};

export type PercentageOfGrossDeal = {
  dealType: "percentage_of_gross";
  percentage: number;
};

export type PercentageOfNetDeal = {
  dealType: "percentage_of_net";
  percentage: number;
  expenseCap?: number;
  hospitalityCap?: number;
};

/**
 * The upside leg of a vs deal. Each variant is a discriminated union on `type`.
 *
 * Walkout-pot upside carries its own guarantee_amount because the breakeven
 * is defined relative to that floor, not to an external guarantee field.
 */
export type VsUpside =
  | {
      type: "percentage_of_net";
      percentage: number;
      expenseCap?: number;
      hospitalityCap?: number;
    }
  | {
      type: "percentage_of_gross";
      percentage: number;
    }
  | {
      type: "tiered_percentage_of_net";
      tiers: TierRule[];
      expenseCap?: number;
      hospitalityCap?: number;
    }
  | {
      type: "tiered_percentage_of_gross";
      tiers: TierRule[];
    }
  | {
      type: "walkout_pot";
      /** The guarantee floor that defines the breakeven point. */
      guaranteeAmount: number;
      breakevenBasis: "gross" | "net_after_expenses";
      /** Decimal fraction of gross above breakeven that goes to artist, e.g. 1.0 for 100%. */
      artistShareAboveBreakeven: number;
      expenseCap?: number;
      hospitalityCap?: number;
    };

export type VsDeal = {
  dealType: "vs";
  guaranteeAmount: number;
  upside: VsUpside;
};

export type DoorDeal = {
  dealType: "door";
  expenseCap?: number;
  hospitalityCap?: number;
};

/** Discriminated union of all base deal shapes. Dispatch on `dealType`. */
export type BaseDeal =
  | FlatDeal
  | PercentageOfGrossDeal
  | PercentageOfNetDeal
  | VsDeal
  | DoorDeal;

// ─── Bonus rules ─────────────────────────────────────────────────────────────

/**
 * The discriminant string values for BonusRule variants.
 * True bonuses only: if condition → add fixed extra payout.
 * Tier ratchets and walkout pots are FormulaAdjustmentRules, not BonusRules.
 */
export type BonusRuleType =
  | "gross_threshold_bonus"
  | "net_threshold_bonus"
  | "attendance_threshold_bonus"
  | "capacity_threshold_bonus"
  | "sellout_bonus";

export type GrossThresholdBonus = {
  type: "gross_threshold_bonus";
  label: string;
  thresholdGross: number;
  amount: number;
  /** If true, this bonus can be earned alongside other gross_threshold bonuses. */
  stacks?: boolean;
};

export type NetThresholdBonus = {
  type: "net_threshold_bonus";
  label: string;
  thresholdNet: number;
  amount: number;
  stacks?: boolean;
};

export type AttendanceThresholdBonus = {
  type: "attendance_threshold_bonus";
  label: string;
  /** Absolute ticket count threshold. */
  thresholdTickets: number;
  amount: number;
};

/**
 * Bonus triggered when paid attendance reaches a fraction of venue capacity.
 * `capacityBasis` flags whether the threshold uses paid tickets, full venue
 * capacity, or is unclear (which should generate a `capacity_threshold_bonus`
 * ambiguity flag).
 */
export type CapacityThresholdBonus = {
  type: "capacity_threshold_bonus";
  label: string;
  /** Fraction of capacity, e.g. 0.9 for 90%. */
  thresholdCapacityPct: number;
  amount: number;
  capacityBasis: "full_capacity" | "paid_attendance" | "unclear";
};

export type SelloutBonus = {
  type: "sellout_bonus";
  label: string;
  amount: number;
};

/** Discriminated union of all true payout bonus rules. */
export type BonusRule =
  | GrossThresholdBonus
  | NetThresholdBonus
  | AttendanceThresholdBonus
  | CapacityThresholdBonus
  | SelloutBonus;

// ─── Formula adjustment rules ─────────────────────────────────────────────────

/**
 * The discriminant string values for FormulaAdjustmentRule variants.
 * These modify the primary formula rather than adding a flat bonus on top.
 */
export type FormulaAdjustmentType =
  | "tier_ratchet"
  | "walkout_pot"
  | "percentage_escalator";

/**
 * A tiered percentage structure where the applicable rate changes based on
 * how gross, net, capacity, or tickets compare to tier boundaries.
 * Examples: "80% net up to X, 90% above X".
 */
export type TierRatchetRule = {
  type: "tier_ratchet";
  basis: "gross" | "net" | "capacity" | "tickets_sold";
  tiers: TierRule[];
};

/**
 * A walkout-pot structure where the artist receives 100% (or some share) of
 * gross above a breakeven point. Typically attached to a floor guarantee in
 * the base deal, but may appear as a standalone adjustment when the deal
 * language is ambiguous about structure.
 */
export type WalkoutPotRule = {
  type: "walkout_pot";
  breakevenBasis: "gross" | "net_after_expenses";
  /** Decimal fraction of gross above breakeven paid to artist. */
  artistShareAboveBreakeven: number;
  expenseCap?: number;
  hospitalityCap?: number;
};

/**
 * A percentage that escalates at a threshold without a guarantee floor.
 * Example: "70% at base, escalates to 80% over $30k gross".
 */
export type PercentageEscalatorRule = {
  type: "percentage_escalator";
  label: string;
  basis: "gross" | "net" | "capacity" | "tickets_sold";
  tiers: TierRule[];
};

/** Discriminated union of formula adjustments. Dispatch on `type`. */
export type FormulaAdjustmentRule =
  | TierRatchetRule
  | WalkoutPotRule
  | PercentageEscalatorRule;

// ─── Recoup rules ─────────────────────────────────────────────────────────────

export type RecoupCategory =
  | "marketing"
  | "hospitality_overage"
  | "production_overage"
  | "prior_advance"
  | "damages"
  | "other";

/**
 * How a recoup is treated in the calculation.
 * `unclear` drives an `AssumptionGroupType = "recoup_treatment"` prompt.
 */
export type RecoupTreatment =
  | "deduct_full"
  | "inside_expense_cap"
  | "inside_hospitality_cap"
  | "exclude"
  | "unclear";

/** A lightweight pointer from a RecoupRule (or any parsed term) to an AmbiguityFlag. */
export type AmbiguityRef = {
  flagId: string;
  type: AmbiguityType;
};

/**
 * A recoup item parsed from deal sources.
 * Recoups have a distinct lifecycle (dispute path) separate from regular expenses.
 * `amount` may be absent when the source language specifies a recoup but not
 * its value — that absence should generate a `recoup_amount_unclear` flag.
 */
export type RecoupRule = {
  id: string;
  category: RecoupCategory;
  label: string;
  amount?: number;
  treatment: RecoupTreatment;
  /** Present when treatment is `unclear` or when the recoup has a data conflict. */
  ambiguity?: AmbiguityRef;
  sourceRefs: SourceRef[];
};

// ─── Ambiguity ────────────────────────────────────────────────────────────────

/**
 * The closed set of ambiguity types the system recognizes.
 * LLM parsers must map to these types; they should not invent new ones.
 * If no type fits, use `source_terms_conflict` or `missing_required_deal_value`
 * and preserve the raw evidence.
 */
export type AmbiguityType =
  // Base deal
  | "deal_type_conflict"
  | "percentage_basis_unclear"
  | "percentage_value_conflict"
  | "guarantee_amount_conflict"
  | "expense_cap_unclear"
  | "hospitality_cap_unclear"
  | "missing_required_deal_value"
  // Bonus
  | "bonus_threshold_unclear"
  | "bonus_basis_unclear"
  | "bonus_stacking_unclear"
  | "bonus_earned_status_unclear"
  // Formula adjustment
  | "formula_adjustment_unsupported"
  | "tier_basis_unclear"
  // Recoup
  | "recoup_treatment_unclear"
  | "recoup_amount_unclear"
  // Actuals treatment
  | "expense_total_treatment_unclear"
  | "expense_cap_scope_unclear"
  | "comp_gross_treatment_unclear"
  // Source conflict
  | "source_terms_conflict";

export type AmbiguityAffectedArea =
  | "base_deal"
  | "bonus"
  | "formula_adjustment"
  | "recoup"
  | "expenses"
  | "comps"
  | "source_conflict"
  | "unsupported_formula";

export type AmbiguitySeverity = "low" | "medium" | "high";

export type AmbiguityStatus = "open" | "resolved" | "dismissed";

/**
 * A specific uncertainty flag derived from parsed deal terms or source conflicts.
 * Flags are display/review structures — not calculation inputs.
 * Calculation uses ParsedDealTerms + SelectedSettlementAssumptions.
 */
export type AmbiguityFlag = {
  id: string;
  showId: string;
  type: AmbiguityType;
  affectedArea: AmbiguityAffectedArea;
  severity: AmbiguitySeverity;
  title: string;
  /** Human-readable explanation of the ambiguity with supporting evidence. */
  evidence: string;
  sourceRefs: SourceRef[];
  /**
   * When set, this flag should present assumption options from the named group
   * in Module 3. The group drives which AssumptionOption list is shown.
   */
  assumptionGroup?: AssumptionGroupType;
  status: AmbiguityStatus;
};

// ─── Parsed deal terms ────────────────────────────────────────────────────────

/**
 * The normalized, structured output of Module 1 LLM parsing.
 *
 * `baseDeal`, `bonusRules`, `formulaAdjustments`, and `recoupRules` are
 * calculation inputs. `ambiguityFlags` and `dealSummary` are display only.
 *
 * Does NOT include actuals (ticket sales, expenses, comps). Those remain in
 * the operational tables and are passed separately to the calculation engine.
 *
 * Provenance fields (schemaVersion, generatedBy, dealId) are stored inside
 * termsJson alongside the calculation fields. They are optional so existing
 * adapter-generated and seed-enriched records continue to deserialise without
 * modification.
 */
export type ParsedDealTerms = {
  id: string;
  showId: string;
  /**
   * ID of the legacy `deals` row used as hint context during LLM parsing.
   * Optional — present when the exporter embedded legacyHints for this show.
   * Never used as a calculation input.
   */
  dealId?: string;
  /** Display-only natural-language summary of the interpreted deal. */
  dealSummary: string;
  baseDeal: BaseDeal;
  bonusRules: BonusRule[];
  formulaAdjustments: FormulaAdjustmentRule[];
  recoupRules: RecoupRule[];
  ambiguityFlags: AmbiguityFlag[];
  sourceRefs: SourceRef[];
  createdAt: string;
  updatedAt: string;
  /**
   * Schema version of the termsJson format.
   * The import pipeline uses this to reject stale or mismatched LLM output.
   * Current version: "1.0".
   * Absent on legacy adapter-generated records (treated as pre-versioned).
   */
  schemaVersion?: string;
  /**
   * Identifies how this ParsedDealTerms was produced:
   *   "adapter:legacy"  — parseLegacyDealToParsedTerms() in adapters.ts
   *   "seed:enriched"   — adapter output + manual enrichment in seed.ts
   *   "llm:<model-id>"  — LLM via the export/import pipeline
   * Absent on legacy adapter-generated records.
   */
  generatedBy?: string;
  /**
   * SHA-256 prefix (first 16 hex chars) of the intake-sources snapshot the LLM
   * received when generating this record. Computed by export-intake-sources and
   * copied verbatim through the LLM pipeline into the ParsedDealTerms output.
   *
   * Used by import-parsed-deal-terms and audit-parsed-deal-terms to detect stale
   * parsed terms: if the current intake-sources.jsonl produces a different hash,
   * the DB sources have changed since the LLM ran (e.g. db:seed was re-run).
   *
   * Absent on records generated before this field was introduced (pre-v1.1).
   */
  intakeHash?: string;
};

// ─── Assumptions ─────────────────────────────────────────────────────────────

/**
 * The named assumption groups that map ambiguity types to Module 3 choices.
 * Each group has a deterministic option list in AssumptionRegistry.
 */
export type AssumptionGroupType =
  | "recoup_treatment"
  | "expense_adjustment"
  | "expense_cap_scope"
  | "comp_gross_adjustment"
  | "bonus_basis"
  | "bonus_stacking"
  | "tier_basis"
  | "percentage_basis"
  | "manual_deal_value_override";

/**
 * A single assumption option rendered in the Module 3 UI.
 * `calculationEffect` is a plain-English description shown to the user.
 * `requiresManualValue` signals that the option needs a numeric input.
 * `hidden` means the option is reserved/placeholder and must not be rendered.
 */
export type AssumptionOption = {
  id: string;
  label: string;
  calculationEffect: string;
  requiresManualValue?: boolean;
  /** When true, the option is a placeholder and must not be shown in the UI. */
  hidden?: boolean;
};

/** A single user choice within one assumption group for a show. */
export type AssumptionSelection = {
  assumptionGroup: AssumptionGroupType;
  selectedOption: string;
  /** Required when AssumptionOption.requiresManualValue is true. */
  manualValue?: number;
  note?: string;
};

/**
 * All user-selected assumptions for a single show, as entered in Module 3.
 * This object, combined with ParsedDealTerms and Actuals, is the full input
 * to the calculation engine.
 */
export type SelectedSettlementAssumptions = {
  showId: string;
  selections: AssumptionSelection[];
  createdByUserId: string;
  createdAt: string;
  updatedAt: string;
};

// ─── Calculation result ───────────────────────────────────────────────────────

/** A single labelled line item in the calculation worksheet. */
export type CalculationStep = {
  label: string;
  value: number;
  note?: string;
};

/**
 * The data source category for a WorksheetLine.
 * Used by the Module 3 UI to apply source-based styling and grouping.
 *
 *   "tickets"    — derived from ticket sales / gross box office
 *   "deal"       — directly from deal terms (guarantee, percentage, floor)
 *   "expenses"   — from recorded expense actuals
 *   "recoup"     — a recoup deduction applied post-formula
 *   "assumption" — value is driven by a user-selected assumption
 *   "bonus"      — a bonus evaluation result (earned or not triggered)
 */
export type StepSource =
  | "tickets"
  | "deal"
  | "expenses"
  | "recoup"
  | "assumption"
  | "bonus";

/**
 * An enriched calculation step for the Module 3 worksheet display.
 * Extends CalculationStep with display metadata used by WorksheetSection.
 *
 * `isSubtotal`     — render as a subtotal row (distinct styling)
 * `isFinal`        — the final artist total line
 * `isNotTriggered` — a bonus that was evaluated but did not trigger;
 *                    shown greyed out, not included in totals
 * `assumptionGroup`— set when the line's value is driven by an assumption;
 *                    the UI can link it to the relevant Module 3 control
 */
export type WorksheetLine = CalculationStep & {
  id: string;
  source: StepSource;
  isSubtotal?: boolean;
  isFinal?: boolean;
  isNotTriggered?: boolean;
  assumptionGroup?: AssumptionGroupType;
};

/**
 * A non-fatal warning attached to a calculation result.
 * `unsupported_formula` means the result may be incomplete.
 * `open_ambiguity` means an unresolved flag was present but a default was used.
 * `manual_adjustment_used` means the user supplied a numeric override.
 */
export type CalculationWarning = {
  type:
    | "unsupported_formula"
    | "missing_required_value"
    | "open_ambiguity"
    | "manual_adjustment_used";
  message: string;
};

/**
 * The full output of the settlement calculation engine for one show.
 * Intended to be serialized into settlements.calculationJson (Step 2+).
 *
 * The `supported` flag mirrors the existing engine contract in dealMath.ts;
 * it will be true for all five deal types once the engine is extended.
 */
export type SettlementCalculationResult = {
  showId: string;
  supported: boolean;
  dealType: DealType;
  totalToArtist: number;
  grossBoxOffice: number;
  netBoxOffice: number;
  totalExpensesUsed: number;
  totalRecoupsUsed: number;
  totalBonusUsed: number;
  steps: CalculationStep[];
  finalFormula: string;
  warnings: CalculationWarning[];
};

// ─── Formula registry key types ───────────────────────────────────────────────

/**
 * The specific formula variant keys used in FormulaRegistry.
 * Vs deals dispatch to one of the `vs_*` variants based on `upside.type`.
 * `calculateVs` is the top-level dispatcher key used in DealTypeRegistry.
 */
export type FormulaKey =
  | "calculateFlat"
  | "calculatePercentageOfGross"
  | "calculatePercentageOfNet"
  | "calculateVs"
  | "calculateVsPercentageOfNet"
  | "calculateVsPercentageOfGross"
  | "calculateVsTieredPercentageOfNet"
  | "calculateVsTieredPercentageOfGross"
  | "calculateDoor";
