/**
 * Deal calculation logic for the in-app settlement tool.
 *
 * Public API is unchanged from v1. Internally this is now a compatibility
 * wrapper: it adapts the legacy Deal row to ParsedDealTerms and delegates
 * to the new formula-registry engine in lib/settlement/calculator.ts.
 *
 * Supported deal types (Step 3):
 *   flat, percentage_of_gross, percentage_of_net,
 *   vs (percentage_of_net upside), vs (percentage_of_gross upside), door
 *
 * Not yet supported (returns { supported: false }):
 *   vs with tiered upside, vs with walkout pot upside
 *
 * Formula adjustments (tier_ratchet etc.) are parsed and warned about but
 * not applied. The result will include a warning in the steps/formula.
 *
 * The existing `parseBonuses` export is unchanged — the show detail page
 * uses it to display legacy bonus badges from bonusesJson.
 */

import type { Deal, Expense, TicketSale, Comp, Bonus } from "@/db/schema";
import type { CalculationWarning, ParsedDealTerms } from "./settlement/types";
import { parseLegacyDealToParsedTerms } from "./settlement/adapters";
import {
  calculateFromParsedTerms,
  type ExtendedCalcResult,
} from "./settlement/calculator";

// ─── Public types (unchanged) ─────────────────────────────────────────────────

export type SettlementCalculation =
  | {
      supported: true;
      grossBoxOffice: number;
      netBoxOffice: number;
      totalExpenses: number;
      totalToArtist: number;
      steps: { label: string; value: number; note?: string }[];
      finalFormula: string;
      // Bonuses that were applied. Empty array if no bonuses on the deal,
      // or if no bonuses triggered.
      bonusesApplied: { label: string; amount: number; reason: string }[];
      // Bonuses that exist on the deal but didn't trigger (helpful context).
      bonusesNotTriggered: { label: string; amount: number; reason: string }[];
      /**
       * Engine warnings for this calculation (Step 6A+).
       * Populated from the formula-registry engine; always present, may be empty.
       *
       * Types:
       *   "unsupported_formula"   — a formula adjustment is present but not applied
       *   "missing_required_value"— a bonus couldn't be evaluated (e.g. no capacity)
       *   "open_ambiguity"        — a default assumption was used (no selection made)
       *   "manual_adjustment_used"— a manual value was selected but no value provided
       */
      warnings: CalculationWarning[];
    }
  | {
      supported: false;
      reason: string;
      dealType: Deal["dealType"];
    };

/**
 * Inputs to calculateSettlement().
 *
 * `comps` is a new optional field. Existing callers that omit it get the
 * same result as before (comp gross adjustment = 0). When comps are passed,
 * any comp where countsTowardGross=true is added to gross at face value.
 *
 * `storedParsedTerms` — when provided, used instead of running the legacy
 * adapter. Enables Module 3 to use DB-backed ParsedDealTerms (which may
 * include richer data such as RecoupRules and multi-source ambiguity flags)
 * while preserving the same SettlementCalculation output shape.
 */
export interface CalcInput {
  deal: Deal;
  ticketSales: TicketSale[];
  expenses: Expense[];
  comps?: Comp[];
  // Capacity is needed to evaluate sellout bonuses. Optional — if omitted,
  // sellout bonuses are reported as "can't determine".
  venueCapacity?: number;
  ticketsSold?: number;
  /**
   * Pre-parsed deal terms from DB. When provided, used instead of running
   * parseLegacyDealToParsedTerms(deal). Actuals (ticket sales, expenses,
   * comps) are still sourced from the input, not from ParsedDealTerms.
   * Falls back to adapter when undefined or null.
   */
  storedParsedTerms?: ParsedDealTerms | null;
}

// ─── Public functions (unchanged signatures) ──────────────────────────────────

/**
 * Parses bonuses_json from a legacy Deal row.
 * Used by the show detail page to display structured bonus badges.
 * Returns the legacy Bonus[] type (from db/schema.ts); the new engine
 * uses BonusRule[] via ParsedDealTerms instead.
 */
export function parseBonuses(deal: Deal): Bonus[] {
  if (!deal.bonusesJson) return [];
  try {
    const parsed = JSON.parse(deal.bonusesJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Calculates artist settlement from a legacy Deal row + show actuals.
 *
 * Internally:
 *   1. Adapts Deal → ParsedDealTerms via parseLegacyDealToParsedTerms().
 *   2. Runs the new formula-registry engine via calculateFromParsedTerms().
 *   3. Converts the ExtendedCalcResult back to the existing SettlementCalculation
 *      shape so all current UI imports continue to work without modification.
 */
export function calculateSettlement(input: CalcInput): SettlementCalculation {
  const { deal, ticketSales, expenses, comps, venueCapacity, ticketsSold, storedParsedTerms } =
    input;

  // Use stored ParsedDealTerms when available (DB-backed, may include richer
  // data like RecoupRules). Fall back to legacy adapter when not provided.
  const parsedTerms = storedParsedTerms ?? parseLegacyDealToParsedTerms(deal);

  const result = calculateFromParsedTerms(parsedTerms, {
    ticketSales,
    expenses,
    comps,
    venueCapacity,
    ticketsSold,
  });

  return toSettlementCalculation(result, deal);
}

// ─── Compatibility conversion ─────────────────────────────────────────────────

/**
 * Maps an ExtendedCalcResult to the legacy SettlementCalculation shape.
 *
 * Key mappings:
 *   totalExpenses  → rawTotalExpenses (uncapped sum of non-absorbed expenses,
 *                    matching legacy behaviour where this field was always
 *                    the raw total regardless of expense caps)
 *   supported      → discriminated union
 */
function toSettlementCalculation(
  result: ExtendedCalcResult,
  deal: Deal,
): SettlementCalculation {
  if (!result.supported) {
    const reason =
      result.warnings
        .filter(
          (w) =>
            w.type === "missing_required_value" ||
            w.type === "unsupported_formula",
        )
        .map((w) => w.message)
        .join(" ") ||
      `${deal.dealType} deals aren't supported in the in-app tool yet.`;

    return {
      supported: false,
      reason,
      dealType: deal.dealType,
    };
  }

  return {
    supported: true,
    grossBoxOffice: result.grossBoxOffice,
    netBoxOffice: result.netBoxOffice,
    totalExpenses: result.rawTotalExpenses,
    totalToArtist: result.totalToArtist,
    steps: result.steps,
    finalFormula: result.finalFormula,
    bonusesApplied: result.bonusesApplied,
    bonusesNotTriggered: result.bonusesNotTriggered,
    warnings: result.warnings,
  };
}
