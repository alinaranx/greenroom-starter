/**
 * Greenroom Settlement Generalization Layer — Legacy Deal Adapter
 *
 * Step 2 of the Greenroom Generalization Spec v1.
 *
 * Translates a legacy `Deal` row (db/schema.ts) into a `ParsedDealTerms`
 * object, bridging the existing structured columns into the new generalization
 * layer WITHOUT requiring any schema changes.
 *
 * Adapter contract:
 *   - Translates existing structured fields only. Does NOT parse new facts
 *     from `dealNotesFreetext` prose.
 *   - Produces ambiguity flags for missing or unclear structured values so
 *     downstream modules (Module 2 display, Module 3 assumption selection)
 *     can surface them correctly.
 *   - Ambiguity flags are display/review output — they do not overwrite the
 *     structured values that flow into the calculation engine.
 *   - `recoupRules` is always empty: legacy recoup data lives on
 *     `settlements.recoupsJson`, not on deal rows.
 *   - `sourceRefs` point to a synthetic `legacy_deal:<id>` source identifier
 *     because no real DealSource rows exist yet; the freetext is carried as
 *     an excerpt for traceability.
 *
 * Scope constraints for Step 2:
 *   - No schema changes.
 *   - No seed changes.
 *   - No UI changes.
 *   - `lib/dealMath.ts` is not touched.
 *   - Formula functions are not implemented.
 *   - `settlements.calculationJson` is not written.
 *   - No hardcoded artist names, show IDs, agent names, or agency names.
 */

import type { Deal } from "@/db/schema";
import type {
  ParsedDealTerms,
  BaseDeal,
  VsUpside,
  BonusRule,
  GrossThresholdBonus,
  FormulaAdjustmentRule,
  TierRule,
  AmbiguityFlag,
  AmbiguityType,
  SourceRef,
} from "./types";
import { AMBIGUITY_TYPE_REGISTRY } from "./registries";

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Converts a legacy `Deal` row into a `ParsedDealTerms` object.
 *
 * This is a deterministic, pure function — same input always produces the
 * same output. Suitable for use in server components, API routes, and tests.
 *
 * Produced `ParsedDealTerms.id` has the prefix `"legacy:"` to distinguish
 * adapter-generated objects from future LLM-parsed records.
 */
export function parseLegacyDealToParsedTerms(deal: Deal): ParsedDealTerms {
  const ctx = makeContext(deal);

  const { bonusRules, formulaAdjustments } = parseLegacyBonusJson(
    ctx,
    deal.bonusesJson,
  );

  const baseDeal = buildBaseDeal(ctx, deal);

  const now = deal.createdAt.toISOString();

  return {
    id: `legacy:${deal.id}`,
    showId: deal.showId,
    dealSummary: buildDealSummary(deal),
    baseDeal,
    bonusRules,
    formulaAdjustments,
    recoupRules: [],
    ambiguityFlags: ctx.flags,
    sourceRefs: [ctx.sourceRef],
    createdAt: now,
    updatedAt: now,
  };
}

// ─── Internal context ─────────────────────────────────────────────────────────

/** Mutable accumulation state threaded through all helper functions. */
type AdapterContext = {
  readonly dealId: string;
  readonly showId: string;
  readonly sourceRef: SourceRef;
  readonly flags: AmbiguityFlag[];
  flagSeq: number;
};

function makeContext(deal: Deal): AdapterContext {
  return {
    dealId: deal.id,
    showId: deal.showId,
    sourceRef: {
      sourceId: `legacy_deal:${deal.id}`,
      excerpt: deal.dealNotesFreetext ?? undefined,
    },
    flags: [],
    flagSeq: 0,
  };
}

function addFlag(
  ctx: AdapterContext,
  type: AmbiguityType,
  evidence: string,
): AmbiguityFlag {
  const meta = AMBIGUITY_TYPE_REGISTRY[type];
  const flag: AmbiguityFlag = {
    id: `legacy_ambiguity:${ctx.dealId}:${ctx.flagSeq++}`,
    showId: ctx.showId,
    type,
    affectedArea: meta.affectedArea,
    severity: meta.defaultSeverity,
    title: meta.label,
    evidence,
    sourceRefs: [ctx.sourceRef],
    assumptionGroup: meta.assumptionGroup ?? undefined,
    status: "open",
  };
  ctx.flags.push(flag);
  return flag;
}

// ─── Deal summary ─────────────────────────────────────────────────────────────

/**
 * Returns the display-only deal summary.
 * Uses `dealNotesFreetext` when present (it is the human-readable source
 * of truth). Falls back to a compact structural description when null.
 */
function buildDealSummary(deal: Deal): string {
  if (deal.dealNotesFreetext?.trim()) return deal.dealNotesFreetext.trim();
  return buildFallbackDealSummary(deal);
}

function buildFallbackDealSummary(deal: Deal): string {
  const fmt = (n: number) => `$${n.toLocaleString("en-US")}`;
  const pct = (n: number) => `${(n * 100).toFixed(0)}%`;

  switch (deal.dealType) {
    case "flat": {
      const g = deal.guaranteeAmount != null ? ` ${fmt(deal.guaranteeAmount)}` : "";
      return `Flat guarantee${g}`;
    }
    case "percentage_of_gross": {
      const p = deal.percentage != null ? ` ${pct(deal.percentage)} of gross` : "";
      return `Percentage of gross${p}`;
    }
    case "percentage_of_net": {
      const parts: string[] = [];
      if (deal.percentage != null) parts.push(`${pct(deal.percentage)} of net`);
      if (deal.expenseCap != null) parts.push(`expense cap ${fmt(deal.expenseCap)}`);
      if (deal.hospitalityCap != null) parts.push(`hospitality cap ${fmt(deal.hospitalityCap)}`);
      return parts.length ? parts.join(", ") : "Percentage of net";
    }
    case "vs": {
      const parts: string[] = [];
      if (deal.guaranteeAmount != null) parts.push(fmt(deal.guaranteeAmount));
      if (deal.percentage != null) {
        const basis = deal.percentageBasis ?? "net";
        parts.push(`vs ${pct(deal.percentage)} of ${basis}`);
      }
      if (deal.expenseCap != null) parts.push(`expense cap ${fmt(deal.expenseCap)}`);
      if (deal.hospitalityCap != null) parts.push(`hospitality cap ${fmt(deal.hospitalityCap)}`);
      return parts.length ? parts.join(", ") : "Guarantee vs percentage";
    }
    case "door": {
      const parts: string[] = ["Door deal"];
      if (deal.expenseCap != null) parts.push(`expense cap ${fmt(deal.expenseCap)}`);
      if (deal.hospitalityCap != null) parts.push(`hospitality cap ${fmt(deal.hospitalityCap)}`);
      return parts.join(", ");
    }
  }
}

// ─── Base deal mapping ────────────────────────────────────────────────────────

function buildBaseDeal(ctx: AdapterContext, deal: Deal): BaseDeal {
  switch (deal.dealType) {
    case "flat":
      return buildFlatDeal(ctx, deal);
    case "percentage_of_gross":
      return buildPercentageOfGrossDeal(ctx, deal);
    case "percentage_of_net":
      return buildPercentageOfNetDeal(ctx, deal);
    case "vs":
      return buildVsDeal(ctx, deal);
    case "door":
      return buildDoorDeal(deal);
  }
}

function buildFlatDeal(ctx: AdapterContext, deal: Deal): BaseDeal {
  if (deal.guaranteeAmount == null) {
    addFlag(
      ctx,
      "missing_required_deal_value",
      "Flat deal is missing a guarantee amount in the structured fields. " +
        "The parsed value has been set to 0 as a placeholder; review required.",
    );
  }
  return {
    dealType: "flat",
    guaranteeAmount: deal.guaranteeAmount ?? 0,
  };
}

function buildPercentageOfGrossDeal(ctx: AdapterContext, deal: Deal): BaseDeal {
  if (deal.percentage == null) {
    addFlag(
      ctx,
      "missing_required_deal_value",
      "Percentage-of-gross deal is missing a percentage in the structured fields. " +
        "The parsed value has been set to 0 as a placeholder; review required.",
    );
  }
  return {
    dealType: "percentage_of_gross",
    percentage: deal.percentage ?? 0,
  };
}

function buildPercentageOfNetDeal(ctx: AdapterContext, deal: Deal): BaseDeal {
  if (deal.percentage == null) {
    addFlag(
      ctx,
      "missing_required_deal_value",
      "Percentage-of-net deal is missing a percentage in the structured fields. " +
        "The parsed value has been set to 0 as a placeholder; review required.",
    );
  }
  // When an expense cap is present, the deal notes may not specify which
  // expense categories count toward the cap. Emit a flag so the user can
  // select the correct scope in Module 3.
  if (deal.expenseCap != null) {
    addFlag(
      ctx,
      "expense_cap_scope_unclear",
      "This deal has an expense cap but the deal notes do not specify which " +
        "expense categories count toward it. Defaulting to all pass-through expenses. " +
        "Select 'Listed categories only' if the deal names specific categories.",
    );
  }
  return {
    dealType: "percentage_of_net",
    percentage: deal.percentage ?? 0,
    ...(deal.expenseCap != null ? { expenseCap: deal.expenseCap } : {}),
    ...(deal.hospitalityCap != null ? { hospitalityCap: deal.hospitalityCap } : {}),
  };
}

function buildVsDeal(ctx: AdapterContext, deal: Deal): BaseDeal {
  if (deal.guaranteeAmount == null) {
    addFlag(
      ctx,
      "missing_required_deal_value",
      "Vs deal is missing a guarantee amount in the structured fields. " +
        "The parsed value has been set to 0 as a placeholder; review required.",
    );
  }
  if (deal.percentage == null) {
    addFlag(
      ctx,
      "missing_required_deal_value",
      "Vs deal is missing a percentage in the structured fields. " +
        "The parsed value has been set to 0 as a placeholder; review required.",
    );
  }
  // Emit expense_cap_scope_unclear when a net-basis vs deal carries an expense
  // cap whose category scope is not specified. Gross-basis deals skip this
  // because no expense deductions apply.
  if (deal.expenseCap != null && deal.percentageBasis !== "gross") {
    addFlag(
      ctx,
      "expense_cap_scope_unclear",
      "This vs deal has an expense cap but the deal notes do not specify which " +
        "expense categories count toward it. Defaulting to all pass-through expenses. " +
        "Select 'Listed categories only' if the deal names specific categories.",
    );
  }
  return {
    dealType: "vs",
    guaranteeAmount: deal.guaranteeAmount ?? 0,
    upside: buildVsUpside(ctx, deal),
  };
}

function buildVsUpside(ctx: AdapterContext, deal: Deal): VsUpside {
  const pct = deal.percentage ?? 0;

  if (deal.percentageBasis === "gross") {
    // Explicit gross basis — no ambiguity.
    return { type: "percentage_of_gross", percentage: pct };
  }

  if (deal.percentageBasis === null) {
    // Basis column is null: the spec instructs us to default to net, but the
    // null itself signals that the deal email may not have specified the basis.
    addFlag(
      ctx,
      "percentage_basis_unclear",
      "Vs deal has a null percentage_basis in the structured fields. " +
        "Defaulted to percentage_of_net. Review the deal notes to confirm the basis.",
    );
  }

  // "net" or null → percentage_of_net upside
  return {
    type: "percentage_of_net",
    percentage: pct,
    ...(deal.expenseCap != null ? { expenseCap: deal.expenseCap } : {}),
    ...(deal.hospitalityCap != null ? { hospitalityCap: deal.hospitalityCap } : {}),
  };
}

function buildDoorDeal(deal: Deal): BaseDeal {
  return {
    dealType: "door",
    ...(deal.expenseCap != null ? { expenseCap: deal.expenseCap } : {}),
    ...(deal.hospitalityCap != null ? { hospitalityCap: deal.hospitalityCap } : {}),
  };
}

// ─── Bonus and formula adjustment mapping ─────────────────────────────────────

type BonusMappingResult = {
  bonusRules: BonusRule[];
  formulaAdjustments: FormulaAdjustmentRule[];
};

/**
 * Parses `bonusesJson` from a legacy deal row and maps each entry to either
 * a `BonusRule` (true payout bonus) or a `FormulaAdjustmentRule`.
 *
 * Mapping:
 *   gross_threshold     → GrossThresholdBonus (bonus_rules)
 *   sellout             → SelloutBonus        (bonus_rules)
 *   attendance_threshold→ AttendanceThresholdBonus (bonus_rules)
 *   tier_ratchet        → TierRatchetRule     (formula_adjustments)
 *                         + tier_basis_unclear flag (basis was not stored)
 *
 * Silently skips malformed entries rather than throwing — the adapter must
 * be robust to any stored JSON shape.
 */
function parseLegacyBonusJson(
  ctx: AdapterContext,
  bonusesJson: string | null,
): BonusMappingResult {
  if (!bonusesJson) return { bonusRules: [], formulaAdjustments: [] };

  let rawArray: unknown[];
  try {
    const parsed: unknown = JSON.parse(bonusesJson);
    if (!Array.isArray(parsed)) return { bonusRules: [], formulaAdjustments: [] };
    rawArray = parsed;
  } catch {
    return { bonusRules: [], formulaAdjustments: [] };
  }

  const bonusRules: BonusRule[] = [];
  const formulaAdjustments: FormulaAdjustmentRule[] = [];

  for (const entry of rawArray) {
    if (!isLegacyBonusEntry(entry)) continue;

    switch (entry.type) {
      case "gross_threshold": {
        const threshold = asNumber(entry.threshold);
        const amount = asNumber(entry.amount);
        if (threshold == null || amount == null) break;
        bonusRules.push({
          type: "gross_threshold_bonus",
          label: entry.label,
          thresholdGross: threshold,
          amount,
          stacks: asBoolean(entry.stacks),
        });
        break;
      }

      case "sellout": {
        const amount = asNumber(entry.amount);
        if (amount == null) break;
        bonusRules.push({
          type: "sellout_bonus",
          label: entry.label,
          amount,
        });
        break;
      }

      case "attendance_threshold": {
        const threshold = asNumber(entry.threshold);
        const amount = asNumber(entry.amount);
        if (threshold == null || amount == null) break;
        bonusRules.push({
          type: "attendance_threshold_bonus",
          label: entry.label,
          thresholdTickets: threshold,
          amount,
        });
        break;
      }

      case "tier_ratchet": {
        // tier_ratchet modifies the primary formula — it is a FormulaAdjustmentRule,
        // not a BonusRule. The legacy schema did not record a calculation basis,
        // so we default to "net" (most common in vs deals) and flag it.
        const tiers = parseLegacyTiers(entry.tiers);
        if (tiers.length === 0) break;

        addFlag(
          ctx,
          "tier_basis_unclear",
          `Legacy tier ratchet "${entry.label}" does not carry a calculation basis ` +
            "(gross / net / capacity / tickets_sold). Defaulted to net. " +
            "Review the deal notes and select the correct tier basis before calculation.",
        );
        formulaAdjustments.push({
          type: "tier_ratchet",
          basis: "net",
          tiers,
        });
        break;
      }

      // No default: unrecognised legacy bonus types are silently skipped.
      // If the type is known but the mapping is incomplete, the entry is
      // dropped rather than producing a potentially incorrect bonus rule.
    }
  }

  // Stacking ambiguity: when there are multiple gross_threshold bonuses and
  // at least one does not carry an explicit stacks value, the calculation
  // engine cannot determine stacking intent from the structured data alone.
  const grossThresholdBonuses = bonusRules.filter(
    (b): b is GrossThresholdBonus => b.type === "gross_threshold_bonus",
  );
  if (
    grossThresholdBonuses.length > 1 &&
    grossThresholdBonuses.some((b) => b.stacks === undefined)
  ) {
    addFlag(
      ctx,
      "bonus_stacking_unclear",
      `${grossThresholdBonuses.length} gross threshold bonuses are present and ` +
        "stacking behaviour is not fully specified on all of them. " +
        "Select whether bonuses stack or only the highest applies.",
    );
  }

  return { bonusRules, formulaAdjustments };
}

// ─── Tier parsing ─────────────────────────────────────────────────────────────

/**
 * Validates and converts a raw tier array from legacy bonusesJson into
 * strongly-typed `TierRule[]`. Returns [] if the input is malformed.
 */
function parseLegacyTiers(raw: unknown): TierRule[] {
  if (!Array.isArray(raw)) return [];
  const result: TierRule[] = [];
  for (const t of raw) {
    if (
      typeof t !== "object" ||
      t === null ||
      typeof (t as Record<string, unknown>).from !== "number" ||
      typeof (t as Record<string, unknown>).percentage !== "number"
    ) {
      continue;
    }
    const obj = t as Record<string, unknown>;
    const to = obj.to === null ? null : asNumber(obj.to);
    // `to` must be either null (open-ended) or a valid number.
    if (to === undefined) continue;
    result.push({
      from: obj.from as number,
      to,
      percentage: obj.percentage as number,
    });
  }
  return result;
}

// ─── Narrow helpers ───────────────────────────────────────────────────────────

/**
 * Minimum structural guard for a legacy bonus entry.
 * Checks only that `type` and `label` are strings — field-level validation
 * happens in the switch branches so malformed entries are skipped, not thrown.
 */
function isLegacyBonusEntry(
  v: unknown,
): v is Record<string, unknown> & { type: string; label: string } {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as Record<string, unknown>).type === "string" &&
    typeof (v as Record<string, unknown>).label === "string"
  );
}

const asNumber = (v: unknown): number | undefined =>
  typeof v === "number" ? v : undefined;

const asBoolean = (v: unknown): boolean | undefined =>
  typeof v === "boolean" ? v : undefined;
