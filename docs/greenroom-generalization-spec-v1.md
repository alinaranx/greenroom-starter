# Greenroom Generalization Spec v1

## Purpose

This spec defines the first generalization layer for Greenroom settlement workflows. The goal is to minimize hardcoded case logic and move the product toward a scalable architecture where deal interpretation, risk detection, assumption selection, calculation, and review are driven by structured objects and registries.

The product principle is:

> LLMs parse and structure deal logic from intake sources. Calculation uses structured terms plus user-selected assumptions. UI displays derived summaries, risks, assumptions, and results. Existing actuals such as ticket sales, expenses, and comps remain the operational source of truth.

---

# 1. Data Structure, Data Flow, and Object Relationships

## 1.1 Core objects

### A. Source Intake Objects

These are the raw or semi-raw materials collected in Module 1.

Examples:

- deal emails
- venue PDFs
- agent notes
- internal notes
- dispute threads
- uploaded source files
- manually entered notes

Suggested object name:

```ts

DealSource

```

Conceptual fields:

```ts

DealSource {

  id: string

  show_id: string

  source_type: "email" | "pdf" | "internal_note" | "agent_note" | "venue_note" | "other"

  title?: string

  raw_text: string

  source_date?: string

  created_at: string

}

```

Role:

- Input to LLM parsing.
- Evidence source for ambiguity flags and risk display.
- Not directly used by the calculation engine.

---

### B. Parsed Deal Terms

This is the normalized interpretation of deal logic from intake sources.

Suggested object name:

```ts

ParsedDealTerms

```

Conceptual shape:

```ts

ParsedDealTerms {

  id: string

  show_id: string

  deal_summary: string

  base_deal: BaseDeal

  bonus_rules: BonusRule[]

  formula_adjustments: FormulaAdjustmentRule[]

  recoup_rules: RecoupRule[]

  ambiguity_flags: AmbiguityFlag[]

  source_refs: SourceRef[]

  created_at: string

  updated_at: string

}

```

Important principles:

- `deal_summary` is display-only. It helps users quickly understand the interpreted deal.
- `base_deal`, `bonus_rules`, `formula_adjustments`, and `recoup_rules` are structured calculation inputs.
- `ambiguity_flags` are derived from unclear or conflicting parsed terms.
- `ParsedDealTerms` should not duplicate ticket sales, actual expenses, or actual comp rows.

---

### C. Base Deal

`base_deal` represents the primary commercial formula of the deal.

It should be modeled as a discriminated union by `deal_type`.

```ts

BaseDeal =

  | FlatDeal

  | PercentageOfGrossDeal

  | PercentageOfNetDeal

  | VsDeal

  | DoorDeal

```

#### FlatDeal

```ts

FlatDeal {

  deal_type: "flat"

  guarantee_amount: number

}

```

#### PercentageOfGrossDeal

```ts

PercentageOfGrossDeal {

  deal_type: "percentage_of_gross"

  percentage: number

}

```

#### PercentageOfNetDeal

```ts

PercentageOfNetDeal {

  deal_type: "percentage_of_net"

  percentage: number

  expense_cap?: number

  hospitality_cap?: number

}

```

#### VsDeal

```ts

VsDeal {

  deal_type: "vs"

  guarantee_amount: number

  upside: VsUpside

}

```

```ts

VsUpside =

  | {

      type: "percentage_of_net"

      percentage: number

      expense_cap?: number

      hospitality_cap?: number

    }

  | {

      type: "percentage_of_gross"

      percentage: number

    }

  | {

      type: "tiered_percentage_of_net"

      tiers: TierRule[]

      expense_cap?: number

      hospitality_cap?: number

    }

  | {

      type: "tiered_percentage_of_gross"

      tiers: TierRule[]

    }

  | {

      type: "walkout_pot"

      guarantee_amount: number

      breakeven_basis: "gross" | "net_after_expenses"

      artist_share_above_breakeven: number

      expense_cap?: number

      hospitality_cap?: number

    }

```

#### DoorDeal

```ts

DoorDeal {

  deal_type: "door"

  expense_cap?: number

  hospitality_cap?: number

}

```

---

### D. Bonus Rules

`bonus_rules` should contain only true additional payout bonuses.

A true bonus means:

> If a condition is met, add a fixed or computed additional amount to artist payment.

It should not include rules that modify the main percentage formula.

Suggested object name:

```ts

BonusRule

```

Conceptual union:

```ts

BonusRule =

  | GrossThresholdBonus

  | NetThresholdBonus

  | AttendanceThresholdBonus

  | CapacityThresholdBonus

  | SelloutBonus

```

Examples:

```ts

GrossThresholdBonus {

  type: "gross_threshold_bonus"

  label: string

  threshold_gross: number

  amount: number

  stacks?: boolean

}

```

```ts

CapacityThresholdBonus {

  type: "capacity_threshold_bonus"

  label: string

  threshold_capacity_pct: number

  amount: number

  capacity_basis: "full_capacity" | "paid_attendance" | "unclear"

}

```

Principle:

- `+$1,000 if gross > $25,000` belongs in `bonus_rules`.
- `80% net up to 80% capacity, 90% above 80% capacity` does not belong in `bonus_rules`; it belongs in `base_deal.upside` or `formula_adjustments`.

---

### E. Formula Adjustment Rules

This object captures deal terms that modify the base formula but are not standalone payout bonuses.

Suggested object name:

```ts

FormulaAdjustmentRule

```

Why this exists:

Some source language uses words like “bonus,” “escalator,” “ratchet,” or “walkout,” but the calculation effect is not a fixed extra payout. It changes the primary formula.

Examples:

- tier ratchet: 80% net up to a threshold, 90% above
- walkout pot: artist receives 100% above breakeven
- split changes by capacity or gross tier

Conceptual union:

```ts

FormulaAdjustmentRule =

  | TierRatchetRule

  | WalkoutPotRule

  | PercentageEscalatorRule

```

```ts

TierRatchetRule {

  type: "tier_ratchet"

  basis: "gross" | "net" | "capacity" | "tickets_sold"

  tiers: TierRule[]

}

```

```ts

TierRule {

  from: number

  to: number | null

  percentage: number

}

```

Product guidance:

- For MVP, formula adjustments can be parsed and displayed even if only some are supported by calculation.
- Unsupported formula adjustments should create an ambiguity or unsupported-calculation flag rather than being silently ignored.

---

### F. Recoup Rules

Recoups are separate from regular expenses because they often have different negotiation language and dispute lifecycle.

Suggested object name:

```ts

RecoupRule

```

Conceptual shape:

```ts

RecoupRule {

  id: string

  category: "marketing" | "hospitality_overage" | "production_overage" | "prior_advance" | "damages" | "other"

  label: string

  amount?: number

  treatment: "deduct_full" | "inside_expense_cap" | "inside_hospitality_cap" | "exclude" | "unclear"

  ambiguity?: AmbiguityRef

  source_refs: SourceRef[]

}

```

Product guidance:

- Recoup amount and treatment should be parsed separately.
- A recoup can be known in amount but unclear in treatment.
- Recoup ambiguity should drive assumption options in Module 3.

---

### G. Actuals

Actuals are operational data already maintained by the venue.

Examples:

- ticket sales
- fees
- expenses
- comps
- settlement status

Suggested existing objects:

```ts

TicketSale[]

Expense[]

Comp[]

Settlement

```

Principles:

- LLM should not recreate actuals from scratch when structured actuals already exist.
- Expenses should continue to use `absorbedByVenue` as the main row-level inclusion flag.
- Comps should continue to use `countsTowardGross` as the main row-level gross inclusion flag.
- Module 3 should not ask the user to adjust every expense or every comp line.
- If source ambiguity affects expenses or comps, it should create show-level assumptions such as manual adjustment amount, not per-line micromanagement.

---

### H. Ambiguity Flags

Ambiguity flags capture specific uncertainty that may affect settlement interpretation, calculation, or review.

Suggested object name:

```ts

AmbiguityFlag

```

Conceptual shape:

```ts

AmbiguityFlag {

  id: string

  show_id: string

  type: AmbiguityType

  affected_area: "base_deal" | "bonus" | "formula_adjustment" | "recoup" | "expenses" | "comps" | "source_conflict" | "unsupported_formula"

  severity: "low" | "medium" | "high"

  title: string

  evidence: string

  source_refs: SourceRef[]

  assumption_group?: AssumptionGroupType

  status: "open" | "resolved" | "dismissed"

}

```

Important principle:

- Ambiguity flags should be derived from parsed structured terms and source conflicts.
- They should not become the calculation source of truth.
- Calculation should use structured terms plus selected assumptions.

---

### I. Settlement Risks

`settlement_risks` can be retained as a display/review table.

Role:

- Present risk flags in Module 2 and Module 4.
- Store evidence and source references.
- Support review workflow.

It should not be the primary calculation input.

Relationship:

```text

ParsedDealTerms + Actuals

        ↓

deriveAmbiguityFlags()

        ↓

SettlementRisks / Module 2 display

        ↓

AssumptionGroups for Module 3

```

---

### J. Selected Assumptions

Selected assumptions represent user choices in Module 3.

Suggested object name:

```ts

SelectedSettlementAssumptions

```

Conceptual shape:

```ts

SelectedSettlementAssumptions {

  show_id: string

  selections: AssumptionSelection[]

  created_by_user_id: string

  created_at: string

  updated_at: string

}

```

```ts

AssumptionSelection {

  assumption_group: AssumptionGroupType

  selected_option: string

  manual_value?: number

  note?: string

}

```

Principle:

- Assumptions should be show-level or category-level where possible.
- Avoid line-item-level adjustment unless absolutely necessary.

---

### K. Calculation Result

Suggested object name:

```ts

SettlementCalculationResult

```

Conceptual shape:

```ts

SettlementCalculationResult {

  show_id: string

  supported: boolean

  deal_type: string

  total_to_artist: number

  gross_box_office: number

  net_box_office: number

  total_expenses_used: number

  total_recoups_used: number

  total_bonus_used: number

  steps: CalculationStep[]

  final_formula: string

  warnings: CalculationWarning[]

}

```

```ts

CalculationStep {

  label: string

  value: number

  note?: string

}

```

```ts

CalculationWarning {

  type: "unsupported_formula" | "missing_required_value" | "open_ambiguity" | "manual_adjustment_used"

  message: string

}

```

---

## 1.2 Data flow by module

### Module 1: Source Intake and Deal Parsing

Input:

```text

DealSource[]

```

Process:

```text

LLM parse sources

→ produce ParsedDealTerms

→ derive AmbiguityFlags

→ optionally write display-oriented SettlementRisks

```

Output:

```text

ParsedDealTerms

AmbiguityFlags

SettlementRisks

```

---

### Module 2: AI Deal Analysis Presentation

Input:

```text

ParsedDealTerms

AmbiguityFlags

SettlementRisks

Actuals summary

```

Display:

- Deal interpretation from `deal_summary`
- Structured key terms from `base_deal`, `bonus_rules`, `formula_adjustments`, `recoup_rules`
- Risk count and risk categories from `AmbiguityFlags`
- Evidence and source refs from `SettlementRisks` or `AmbiguityFlags`

Output:

- No calculation decision yet.
- User understands what the system interpreted and what remains unclear.

---

### Module 3: Assumption-Based Deal Calculation

Input:

```text

ParsedDealTerms

Actuals

AmbiguityFlags

AssumptionRegistry

SelectedSettlementAssumptions

FormulaRegistry

```

Process:

```text

Deal type selects base formula

Ambiguity type selects assumption group

User selects assumption options

Calculation engine computes settlement

```

Output:

```text

SettlementCalculationResult

SelectedSettlementAssumptions

```

---

### Module 4: Share and Review

Input:

```text

ParsedDealTerms

AmbiguityFlags

SelectedSettlementAssumptions

SettlementCalculationResult

SettlementRisks

```

Display:

- Final deal interpretation
- Calculation result
- Open/resolved assumptions
- Risk flags and evidence
- Review/sign-off package

Output:

- Reviewable settlement package for artist team / agent / internal user.

---

# 2. Category Definitions and Registries

## 2.1 Deal Type Registry

```ts

DealType =

  | "flat"

  | "percentage_of_gross"

  | "percentage_of_net"

  | "vs"

  | "door"

```

Registry:

```ts

DealTypeRegistry = {

  flat: {

    label: "Flat guarantee",

    required_fields: ["guarantee_amount"],

    formula: "calculateFlat"

  },

  percentage_of_gross: {

    label: "Percentage of gross",

    required_fields: ["percentage"],

    formula: "calculatePercentageOfGross"

  },

  percentage_of_net: {

    label: "Percentage of net",

    required_fields: ["percentage"],

    optional_fields: ["expense_cap", "hospitality_cap"],

    formula: "calculatePercentageOfNet"

  },

  vs: {

    label: "Guarantee vs percentage",

    required_fields: ["guarantee_amount", "upside"],

    formula: "calculateVs"

  },

  door: {

    label: "Door deal",

    required_fields: [],

    optional_fields: ["expense_cap", "hospitality_cap"],

    formula: "calculateDoor"

  }

}

```

---

## 2.2 Formula Registry

Formula registry maps structured deal terms to calculation functions.

```ts

FormulaRegistry = {

  flat: calculateFlat,

  percentage_of_gross: calculatePercentageOfGross,

  percentage_of_net: calculatePercentageOfNet,

  vs_percentage_of_net: calculateVsPercentageOfNet,

  vs_percentage_of_gross: calculateVsPercentageOfGross,

  vs_tiered_percentage_of_net: calculateVsTieredPercentageOfNet,

  vs_tiered_percentage_of_gross: calculateVsTieredPercentageOfGross,

  door: calculateDoor

}

```

### Formula definitions

#### A. Flat

```text

artist_payment = guarantee_amount + earned_bonus_total - recoup_total

```

#### B. Percentage of Gross

```text

artist_payment = gross_basis × percentage + earned_bonus_total - recoup_total

```

`gross_basis` may include comp gross adjustment if assumptions require it.

#### C. Percentage of Net

```text

net_basis = gross_basis - fees - allowed_expenses

artist_payment = max(0, net_basis × percentage) + earned_bonus_total - recoup_total

```

#### D. Vs: Guarantee vs Percentage of Net

```text

net_basis = gross_basis - fees - allowed_expenses

percentage_payout = max(0, net_basis × percentage)

base_payment = max(guarantee_amount, percentage_payout)

artist_payment = base_payment + earned_bonus_total - recoup_total

```

#### E. Vs: Guarantee vs Percentage of Gross

```text

percentage_payout = gross_basis × percentage

base_payment = max(guarantee_amount, percentage_payout)

artist_payment = base_payment + earned_bonus_total - recoup_total

```

#### F. Vs: Tiered Percentage of Net

```text

net_basis = gross_basis - fees - allowed_expenses

percentage_payout = applyTieredPercentage(net_basis, tiers)

base_payment = max(guarantee_amount, percentage_payout)

artist_payment = base_payment + earned_bonus_total - recoup_total

```

#### G. Door Deal

```text

artist_payment = max(0, gross_basis - allowed_expenses) + earned_bonus_total - recoup_total

```

Notes:

- Formula functions should not decide ambiguity treatment on their own.
- They should receive resolved assumption values.
- If required structured fields are missing, return unsupported with warning.

---

## 2.3 Bonus Rule Registry

```ts

BonusRuleType =

  | "gross_threshold_bonus"

  | "net_threshold_bonus"

  | "attendance_threshold_bonus"

  | "capacity_threshold_bonus"

  | "sellout_bonus"

```

Registry:

```ts

BonusRuleRegistry = {

  gross_threshold_bonus: evaluateGrossThresholdBonus,

  net_threshold_bonus: evaluateNetThresholdBonus,

  attendance_threshold_bonus: evaluateAttendanceThresholdBonus,

  capacity_threshold_bonus: evaluateCapacityThresholdBonus,

  sellout_bonus: evaluateSelloutBonus

}

```

### Bonus evaluation principles

- Bonus rules only add payout when conditions are met.
- Bonus rules should return both earned and not-earned results for display.
- If bonus basis is unclear, create an ambiguity flag and require assumption selection.

---

## 2.4 Formula Adjustment Registry

```ts

FormulaAdjustmentType =

  | "tier_ratchet"

  | "walkout_pot"

  | "percentage_escalator"

```

Registry:

```ts

FormulaAdjustmentRegistry = {

  tier_ratchet: applyTierRatchet,

  walkout_pot: applyWalkoutPot,

  percentage_escalator: applyPercentageEscalator

}

```

MVP guidance:

- If implementation is too large, parse and display formula adjustments first.
- Unsupported formula adjustment should create `unsupported_formula` warning.
- Do not silently treat formula adjustments as normal bonus rules.

---

## 2.5 Recoup Treatment Registry

```ts

RecoupTreatment =

  | "deduct_full"

  | "inside_expense_cap"

  | "inside_hospitality_cap"

  | "exclude"

  | "unclear"

```

Registry:

```ts

RecoupTreatmentRegistry = {

  deduct_full: calculateDeductFullRecoup,

  inside_expense_cap: calculateRecoupInsideExpenseCap,

  inside_hospitality_cap: calculateRecoupInsideHospitalityCap,

  exclude: calculateExcludeRecoup

}

```

Treatment definitions:

### deduct_full

```text

recoup_total = full recoup amount deducted after base payment

```

### inside_expense_cap

```text

recoup amount is treated as part of allowed expenses subject to expense cap

```

### inside_hospitality_cap

```text

recoup amount is treated as part of hospitality subject to hospitality cap

```

### exclude

```text

recoup amount is not deducted in this calculation

```

---

## 2.6 Ambiguity Type Registry

Ambiguity types should be specific enough to drive assumptions, but not so granular that every line item becomes a separate workflow.

```ts

AmbiguityType =

  | "deal_type_conflict"

  | "percentage_basis_unclear"

  | "percentage_value_conflict"

  | "guarantee_amount_conflict"

  | "expense_cap_unclear"

  | "hospitality_cap_unclear"

  | "bonus_threshold_unclear"

  | "bonus_basis_unclear"

  | "bonus_stacking_unclear"

  | "bonus_earned_status_unclear"

  | "formula_adjustment_unsupported"

  | "tier_basis_unclear"

  | "recoup_treatment_unclear"

  | "recoup_amount_unclear"

  | "expense_total_treatment_unclear"

  | "comp_gross_treatment_unclear"

  | "source_terms_conflict"

  | "missing_required_deal_value"

```

### Ambiguity categories

#### Base deal ambiguity

- `deal_type_conflict`
- `percentage_basis_unclear`
- `percentage_value_conflict`
- `guarantee_amount_conflict`
- `expense_cap_unclear`
- `hospitality_cap_unclear`
- `missing_required_deal_value`

#### Bonus ambiguity

- `bonus_threshold_unclear`
- `bonus_basis_unclear`
- `bonus_stacking_unclear`
- `bonus_earned_status_unclear`

#### Formula adjustment ambiguity

- `formula_adjustment_unsupported`
- `tier_basis_unclear`

#### Recoup ambiguity

- `recoup_treatment_unclear`
- `recoup_amount_unclear`

#### Actuals treatment ambiguity

- `expense_total_treatment_unclear`
- `comp_gross_treatment_unclear`

#### Source conflict ambiguity

- `source_terms_conflict`

---

## 2.7 Assumption Group Registry

Assumption groups map ambiguity types to user-selectable treatment options in Module 3.

```ts

AssumptionGroupType =

  | "recoup_treatment"

  | "expense_adjustment"

  | "comp_gross_adjustment"

  | "bonus_basis"

  | "bonus_stacking"

  | "tier_basis"

  | "percentage_basis"

  | "manual_deal_value_override"

```

Registry:

```ts

AssumptionRegistry = {

  recoup_treatment: RecoupTreatmentOptions,

  expense_adjustment: ExpenseAdjustmentOptions,

  comp_gross_adjustment: CompGrossAdjustmentOptions,

  bonus_basis: BonusBasisOptions,

  bonus_stacking: BonusStackingOptions,

  tier_basis: TierBasisOptions,

  percentage_basis: PercentageBasisOptions,

  manual_deal_value_override: ManualDealValueOverrideOptions

}

```

---

### A. Recoup Treatment Options

Triggered by:

- `recoup_treatment_unclear`

Options:

```ts

RecoupTreatmentOptions = [

  {

    id: "exclude_recoup",

    label: "Exclude recoup",

    calculation_effect: "recoup_total = 0"

  },

  {

    id: "include_in_expense_cap",

    label: "Include in expense cap",

    calculation_effect: "recoup treated as expense subject to expense cap"

  },

  {

    id: "include_in_hospitality_cap",

    label: "Include in hospitality cap",

    calculation_effect: "recoup treated as hospitality subject to hospitality cap"

  },

  {

    id: "deduct_full_recoup",

    label: "Deduct full recoup",

    calculation_effect: "full recoup deducted from artist payment"

  }

]

```

---

### B. Expense Adjustment Options

Triggered by:

- `expense_total_treatment_unclear`
- `expense_cap_unclear`
- `hospitality_cap_unclear`

Options:

```ts

ExpenseAdjustmentOptions = [

  {

    id: "use_recorded_expenses",

    label: "Use recorded expenses",

    calculation_effect: "use existing expenses where absorbedByVenue = false"

  },

  {

    id: "manual_expense_total_override",

    label: "Manual expense total override",

    requires_manual_value: true,

    calculation_effect: "replace allowed expense total with user-entered value"

  },

  {

    id: "manual_expense_adjustment",

    label: "Manual expense adjustment",

    requires_manual_value: true,

    calculation_effect: "add or subtract user-entered adjustment from recorded allowed expenses"

  }

]

```

Product guidance:

- Do not create per-expense toggles in Module 3 for MVP.
- Row-level `absorbedByVenue` remains the primary operational inclusion control.

---

### C. Comp Gross Adjustment Options

Triggered by:

- `comp_gross_treatment_unclear`

Options:

```ts

CompGrossAdjustmentOptions = [

  {

    id: "use_recorded_comp_flags",

    label: "Use recorded comp flags",

    calculation_effect: "include only comps where countsTowardGross = true"

  },

  {

    id: "exclude_all_comps_from_gross",

    label: "Exclude all comps from gross",

    calculation_effect: "comp gross adjustment = 0"

  },

  {

    id: "include_all_comps_at_face_value",

    label: "Include all comps at face value",

    calculation_effect: "gross_basis += sum(comp.count × comp.faceValue)"

  },

  {

    id: "manual_comp_gross_adjustment",

    label: "Manual comp gross adjustment",

    requires_manual_value: true,

    calculation_effect: "gross_basis += user-entered value"

  }

]

```

---

### D. Bonus Basis Options

Triggered by:

- `bonus_basis_unclear`
- `bonus_earned_status_unclear`

Options:

```ts

BonusBasisOptions = [

  {

    id: "use_gross_basis",

    label: "Evaluate against gross",

    calculation_effect: "bonus threshold evaluated using gross_basis"

  },

  {

    id: "use_net_basis",

    label: "Evaluate against net",

    calculation_effect: "bonus threshold evaluated using net_basis"

  },

  {

    id: "use_paid_attendance",

    label: "Evaluate against paid attendance",

    calculation_effect: "capacity/attendance threshold uses paid tickets sold"

  },

  {

    id: "use_full_capacity",

    label: "Evaluate against full capacity",

    calculation_effect: "capacity threshold uses venue capacity"

  },

  {

    id: "manual_bonus_override",

    label: "Manual bonus override",

    requires_manual_value: true,

    calculation_effect: "replace earned bonus amount with user-entered value"

  }

]

```

---

### E. Bonus Stacking Options

Triggered by:

- `bonus_stacking_unclear`

Options:

```ts

BonusStackingOptions = [

  {

    id: "allow_stacking",

    label: "Allow stacking",

    calculation_effect: "multiple earned bonuses can be added together"

  },

  {

    id: "highest_bonus_only",

    label: "Highest bonus only",

    calculation_effect: "only the highest earned bonus is applied"

  },

  {

    id: "manual_bonus_total",

    label: "Manual bonus total",

    requires_manual_value: true,

    calculation_effect: "replace total earned bonus with user-entered amount"

  }

]

```

---

### F. Tier Basis Options

Triggered by:

- `tier_basis_unclear`

Options:

```ts

TierBasisOptions = [

  {

    id: "tier_by_gross",

    label: "Tier by gross",

    calculation_effect: "tier thresholds evaluated against gross_basis"

  },

  {

    id: "tier_by_net",

    label: "Tier by net",

    calculation_effect: "tier thresholds evaluated against net_basis"

  },

  {

    id: "tier_by_paid_attendance",

    label: "Tier by paid attendance",

    calculation_effect: "tier thresholds evaluated against paid tickets sold"

  },

  {

    id: "tier_by_capacity_pct",

    label: "Tier by capacity percentage",

    calculation_effect: "tier thresholds evaluated against paid tickets / venue capacity"

  }

]

```

---

### G. Percentage Basis Options

Triggered by:

- `percentage_basis_unclear`

Options:

```ts

PercentageBasisOptions = [

  {

    id: "percentage_of_gross",

    label: "Percentage of gross",

    calculation_effect: "percentage payout uses gross_basis"

  },

  {

    id: "percentage_of_net",

    label: "Percentage of net",

    calculation_effect: "percentage payout uses net_basis after fees and allowed expenses"

  }

]

```

---

### H. Manual Deal Value Override Options

Triggered by:

- `percentage_value_conflict`
- `guarantee_amount_conflict`
- `expense_cap_unclear`
- `hospitality_cap_unclear`
- `missing_required_deal_value`

Options:

```ts

ManualDealValueOverrideOptions = [

  {

    id: "manual_guarantee_amount",

    label: "Manual guarantee amount",

    requires_manual_value: true

  },

  {

    id: "manual_percentage",

    label: "Manual percentage",

    requires_manual_value: true

  },

  {

    id: "manual_expense_cap",

    label: "Manual expense cap",

    requires_manual_value: true

  },

  {

    id: "manual_hospitality_cap",

    label: "Manual hospitality cap",

    requires_manual_value: true

  }

]

```

---

## 2.8 Risk Display Registry

Risk display should be deterministic where possible, not freely generated by LLM.

```ts

RiskDisplayRegistry = {

  recoup_treatment_unclear: {

    title: "Recoup treatment unclear",

    affected_area: "Recoup",

    default_severity: "high"

  },

  bonus_basis_unclear: {

    title: "Bonus basis unclear",

    affected_area: "Bonus",

    default_severity: "medium"

  },

  expense_total_treatment_unclear: {

    title: "Expense treatment unclear",

    affected_area: "Expenses",

    default_severity: "medium"

  },

  comp_gross_treatment_unclear: {

    title: "Comp gross treatment unclear",

    affected_area: "Comps",

    default_severity: "medium"

  },

  formula_adjustment_unsupported: {

    title: "Formula adjustment not supported",

    affected_area: "Formula",

    default_severity: "high"

  }

}

```

LLM may generate evidence, but titles, categories, and assumption mapping should come from registry values.

---

# 3. Implementation Principles for Future LLM Coding Prompts

## 3.1 What should be hardcoded

Hardcode stable product taxonomies and registries:

- deal types
- formula registry keys
- ambiguity types
- assumption options
- risk display labels

These are product definitions, not case-specific hardcode.

## 3.2 What should not be hardcoded

Do not hardcode:

- Coastal Spell-specific logic
- WME-specific logic
- Daniel Hwang-specific logic
- specific artist/show names
- specific recoup labels as special cases
- UI rows that only work for one deal type

## 3.3 What LLM parsing should produce

LLM should produce structured terms conforming to known schemas.

LLM should not invent new ambiguity types or assumption options.

If source language does not fit the current taxonomy, use:

```ts

unsupported_formula

source_terms_conflict

missing_required_deal_value

```

and preserve evidence for human review.

## 3.4 MVP scope recommendation

For the first implementation pass:

1. Define types and registries.
2. Refactor calculation engine to formula registry pattern.
3. Support all five base deal types at least in simple form.
4. Add recoup treatment assumptions.
5. Add show-level expense adjustment assumptions.
6. Add comp gross adjustment assumptions.
7. Display formula adjustments even if not fully supported.
8. Avoid per-line expense or per-line comp adjustment in Module 3.

---

# 4. Recommended Coding Tool Strategy

## Claude Code CLI

Best for:

- multi-file refactors
- schema/type design
- calculation engine refactor
- registry creation
- reasoning-heavy code changes
- preserving architecture across files

Use Claude Code CLI when the task is architectural and affects several files.

## Cursor

Best for:

- smaller targeted edits
- UI layout changes
- component-level polish
- quick inline fixes
- navigating code and asking local questions

Use Cursor when the structure is already defined and the task is implementation detail or UI polish.

## Recommended approach

Use Claude Code CLI for the first generalization pass because this work requires coordinated changes across schema, calculation logic, query helpers, seed data, and UI modules.

Use Cursor afterwards for reviewing, adjusting UI details, and making smaller refinements.