/**
 * audit-disputed-deals
 *
 * Read-only audit of every past show where the settlement was disputed,
 * revised, or finalized/paid with at least one disputed recoup remaining.
 *
 * Outputs:
 *   A. Dispute summary (counts + % of past shows)
 *   B. Dispute reason breakdown
 *   C. Ambiguity coverage for disputed shows
 *   D. Recommended product handling
 *   E. Full per-show detail rows
 *
 * Do not change product behavior.
 *
 * Run:
 *   npx tsx scripts/audit-disputed-deals.ts
 */

import { db, client } from "@/db/index";
import {
  shows,
  deals,
  ticketSales,
  expenses,
  comps,
  settlements,
  parsedDealTermsTable,
  venues,
} from "@/db/schema";
import type {
  Expense,
  TicketSale,
  Comp,
  Deal,
  Settlement,
  Recoup,
} from "@/db/schema";
import type {
  ParsedDealTerms,
  AmbiguityType,
  AssumptionGroupType,
  AmbiguityFlag,
} from "@/lib/settlement/types";
import { AMBIGUITY_TYPE_REGISTRY, ASSUMPTION_REGISTRY } from "@/lib/settlement/registries";
import { calculateFromParsedTerms } from "@/lib/settlement/calculator";
import { parseLegacyDealToParsedTerms } from "@/lib/settlement/adapters";
import { lte, inArray, asc } from "drizzle-orm";
import { artists } from "@/db/schema";

// ─── Replicated constants from worksheet.tsx / audit-settlement-coverage ──────

const FLAG_VISIBLE_OPTIONS: Partial<Record<AmbiguityType, readonly string[]>> = {
  percentage_value_conflict: ["manual_percentage"],
  guarantee_amount_conflict: ["manual_guarantee_amount"],
  expense_cap_unclear:       ["manual_expense_cap"],
  hospitality_cap_unclear:   ["manual_hospitality_cap"],
  bonus_threshold_unclear:   ["manual_bonus_override"],
};

const DEFAULT_OPTION: Partial<Record<AssumptionGroupType, string>> = {
  recoup_treatment:      "exclude_recoup",
  expense_adjustment:    "use_recorded_expenses",
  comp_gross_adjustment: "use_recorded_comp_flags",
  bonus_stacking:        "allow_stacking",
  expense_cap_scope:     "all_expenses",
};

const RECOUP_OPTIONS_BY_CATEGORY: Record<string, readonly string[]> = {
  marketing:           ["exclude_recoup", "include_in_expense_cap",     "deduct_full_recoup"],
  hospitality_overage: ["exclude_recoup", "include_in_hospitality_cap", "deduct_full_recoup"],
  production_overage:  ["exclude_recoup", "include_in_expense_cap",     "deduct_full_recoup"],
  prior_advance:       ["exclude_recoup",                                "deduct_full_recoup"],
  damages:             ["exclude_recoup",                                "deduct_full_recoup"],
  other:               ["exclude_recoup", "include_in_expense_cap",     "deduct_full_recoup"],
};

const GROUP_CALC_WIRED: Record<AssumptionGroupType, boolean> = {
  recoup_treatment:           true,
  expense_adjustment:         true,
  expense_cap_scope:          true,
  comp_gross_adjustment:      true,
  bonus_basis:                true,
  bonus_stacking:             true,
  tier_basis:                 false,
  percentage_basis:           true,
  manual_deal_value_override: true,
};

// ─── Dispute reason enum ──────────────────────────────────────────────────────

type DisputeReason =
  | "marketing_recoup_treatment"
  | "recoup_amount_unclear"
  | "hospitality_overage"
  | "production_overage"
  | "expense_cap_scope"
  | "expense_total_treatment"
  | "comp_treatment"
  | "bonus_threshold_earned_status"
  | "unsupported_tier_ratchet_formula"
  | "source_terms_conflict"
  | "stale_status_lifecycle"
  | "unknown_insufficient_notes";

const DISPUTE_REASON_LABELS: Record<DisputeReason, string> = {
  marketing_recoup_treatment:      "marketing recoup treatment",
  recoup_amount_unclear:           "recoup amount unclear",
  hospitality_overage:             "hospitality overage",
  production_overage:              "production overage",
  expense_cap_scope:               "expense cap scope",
  expense_total_treatment:         "expense total treatment",
  comp_treatment:                  "comp treatment",
  bonus_threshold_earned_status:   "bonus threshold / earned status",
  unsupported_tier_ratchet_formula:"unsupported tier/ratchet formula",
  source_terms_conflict:           "source terms conflict",
  stale_status_lifecycle:          "stale status / lifecycle",
  unknown_insufficient_notes:      "unknown / insufficient notes",
};

// ─── Recommended handling enum ────────────────────────────────────────────────

type Handling =
  | "ambiguity_assumption"
  | "manual_adjustment"
  | "source_reparse"
  | "formula_implementation"
  | "dispute_workflow_only";

const HANDLING_LABELS: Record<Handling, string> = {
  ambiguity_assumption:    "ambiguity-triggered assumption",
  manual_adjustment:       "manual adjustment with reason/source note",
  source_reparse:          "source update / re-parse needed",
  formula_implementation:  "formula implementation needed",
  dispute_workflow_only:   "dispute workflow / status cleanup only",
};

// ─── Types ────────────────────────────────────────────────────────────────────

type GroupEntry = {
  group: AssumptionGroupType;
  flags: AmbiguityFlag[];
  visibleOptionIds: Set<string> | undefined;
};

type DisputeAnalysis = {
  showId: string;
  artistName: string;
  showDate: string;
  dealType: string;
  venueName: string;

  // Settlement state
  settlementStatus: string;
  grossBoxOffice: number | null;
  netBoxOffice: number | null;
  totalExpenses: number | null;
  totalToArtist: number | null;
  settlementNotes: string | null;
  internalNotes: string | null;
  signoffText: string | null;

  // Deal summary
  dealNotes: string | null;

  // Recoups
  recoups: Recoup[];
  disputedRecoups: Recoup[];
  unclearRecoups: { category: string; label: string; amount?: number }[];  // from ParsedDealTerms.recoupRules

  // Dispute inclusion reason
  inclusionReason: "disputed_status" | "revised_status" | "paid_finalized_with_disputed_recoup";

  // Ambiguity
  openFlags: AmbiguityFlag[];
  actionableGroups: AssumptionGroupType[];
  displayOnlyFlagTypes: AmbiguityType[];
  hasUnsupportedFormula: boolean;
  hasAnyActionableFlag: boolean;
  hasOnlyDisplayOnlyFlags: boolean;
  noAmbiguityFlags: boolean;
  missedByParser: boolean;  // has dispute evidence but no flags

  // Calculator output (baseline)
  calculatorTotalToArtist: number;
  calculationSupported: boolean;

  // Inferred dispute reason(s)
  disputeReasons: DisputeReason[];
  disputeReasonEvidence: string[];  // quoted field excerpts

  // Recommended handling
  recommendedHandling: Handling;
  handlingRationale: string;
};

// ─── Helpers: assumption groups (mirrors audit-settlement-coverage) ───────────

function buildAssumptionGroups(parsedTerms: ParsedDealTerms): GroupEntry[] {
  const seen = new Set<AssumptionGroupType>();
  const groups: GroupEntry[] = [];

  for (const flag of (parsedTerms.ambiguityFlags ?? [])) {
    if (flag.status !== "open") continue;

    const registryEntry = AMBIGUITY_TYPE_REGISTRY[flag.type as AmbiguityType];
    const g = registryEntry?.assumptionGroup ?? null;
    if (!g) continue;

    const flagAllowed = FLAG_VISIBLE_OPTIONS[flag.type as AmbiguityType];

    if (seen.has(g)) {
      const existing = groups.find((x) => x.group === g)!;
      existing.flags.push(flag);
      if (existing.visibleOptionIds !== undefined && flagAllowed !== undefined) {
        for (const id of flagAllowed) existing.visibleOptionIds.add(id);
      } else {
        existing.visibleOptionIds = undefined;
      }
    } else {
      seen.add(g);
      groups.push({
        group: g,
        flags: [flag],
        visibleOptionIds: flagAllowed ? new Set(flagAllowed) : undefined,
      });
    }
  }

  // expense_cap_scope is now flag-driven only (expense_cap_scope_unclear).
  // Do not add it unconditionally for vs/pct_net/door deals.

  const recoupEntry = groups.find((x) => x.group === "recoup_treatment");
  if (recoupEntry) {
    const unclearCategories = new Set(
      (parsedTerms.recoupRules ?? []).filter((r) => r.treatment === "unclear").map((r) => r.category),
    );
    if (unclearCategories.size > 0) {
      const catIds = new Set<string>();
      for (const cat of unclearCategories) {
        for (const id of (RECOUP_OPTIONS_BY_CATEGORY[cat] ?? [])) catIds.add(id);
      }
      recoupEntry.visibleOptionIds = catIds;
    }
  }

  return groups;
}

function isGroupActionable(entry: GroupEntry, parsedTerms: ParsedDealTerms): boolean {
  const { group, visibleOptionIds } = entry;
  if (!GROUP_CALC_WIRED[group]) return false;

  const allOptions = ASSUMPTION_REGISTRY[group];
  const defaultId = DEFAULT_OPTION[group];
  const visibleOptions = allOptions.filter(
    (o) => !o.hidden && (!visibleOptionIds || visibleOptionIds.has(o.id)),
  );
  if (visibleOptions.length === 0) return false;

  const nonDefaultOptions = visibleOptions.filter((o) => o.id !== defaultId);

  if (group === "recoup_treatment") {
    const hasUnclearRecoups = (parsedTerms.recoupRules ?? []).some((r) => r.treatment === "unclear");
    if (!hasUnclearRecoups) return false;
    return nonDefaultOptions.length > 0;
  }
  if (group === "bonus_stacking") {
    if ((parsedTerms.bonusRules ?? []).length < 2) return false;
    return nonDefaultOptions.length > 0;
  }
  if (group === "bonus_basis") {
    if (visibleOptions.some((o) => o.id === "manual_bonus_override")) return true;
    const hasUnclearCapacityBonus = (parsedTerms.bonusRules ?? []).some(
      (r) => r.type === "capacity_threshold_bonus" && r.capacityBasis === "unclear",
    );
    return hasUnclearCapacityBonus && nonDefaultOptions.length > 0;
  }
  if (group === "expense_cap_scope") {
    return visibleOptions.some((o) => o.id === "negotiated_expense_adjustment");
  }
  if (group === "percentage_basis") {
    return parsedTerms.baseDeal?.dealType === "vs";
  }
  return nonDefaultOptions.length > 0;
}

function getDisplayOnlyFlagTypes(flags: AmbiguityFlag[]): AmbiguityType[] {
  const out: AmbiguityType[] = [];
  for (const flag of flags) {
    if (flag.status !== "open") continue;
    const registryEntry = AMBIGUITY_TYPE_REGISTRY[flag.type as AmbiguityType];
    if (!registryEntry?.assumptionGroup) out.push(flag.type as AmbiguityType);
  }
  return out;
}

// ─── Dispute reason inference ─────────────────────────────────────────────────

/**
 * Conservatively infer dispute reasons from available evidence.
 * Returns reasons[] and evidence[] (quoted fields).
 */
function inferDisputeReasons(
  settlement: Settlement,
  show: { internalNotes: string | null },
  deal: Deal,
  disputedRecoups: Recoup[],
  parsedTerms: ParsedDealTerms,
  openFlags: AmbiguityFlag[],
  hasUnsupportedFormula: boolean,
): { reasons: DisputeReason[]; evidence: string[] } {
  const reasons = new Set<DisputeReason>();
  const evidence: string[] = [];

  const notes = (settlement.notes ?? "").toLowerCase();
  const internalNotes = (show.internalNotes ?? "").toLowerCase();
  const signoff = (settlement.signoffText ?? "").toLowerCase();
  const dealNotes = (deal.dealNotesFreetext ?? "").toLowerCase();
  const allText = notes + " " + internalNotes + " " + signoff + " " + dealNotes;

  // ── 1. Recoup-category-based reasons ────────────────────────────────────
  for (const recoup of disputedRecoups) {
    if (recoup.category === "marketing") {
      reasons.add("marketing_recoup_treatment");
      evidence.push(`disputed recoup: label="${recoup.label}" amount=${recoup.amount} category=marketing`);
    }
    if (recoup.category === "hospitality_overage") {
      reasons.add("hospitality_overage");
      evidence.push(`disputed recoup: label="${recoup.label}" amount=${recoup.amount} category=hospitality_overage`);
    }
    if (recoup.category === "production_overage") {
      reasons.add("production_overage");
      evidence.push(`disputed recoup: label="${recoup.label}" amount=${recoup.amount} category=production_overage`);
    }
    if (recoup.category === "prior_advance" || recoup.category === "damages") {
      reasons.add("recoup_amount_unclear");
      evidence.push(`disputed recoup: label="${recoup.label}" amount=${recoup.amount} category=${recoup.category}`);
    }
    if (recoup.category === "other") {
      // "other" disputed recoups — check notes for more specifics
      if (allText.includes("expense") || allText.includes("cap")) {
        reasons.add("expense_cap_scope");
      } else {
        reasons.add("recoup_amount_unclear");
      }
      evidence.push(`disputed recoup (other): label="${recoup.label}" amount=${recoup.amount}`);
    }
  }

  // ── 2. Keyword scan of settlement notes ──────────────────────────────────
  if (settlement.notes) {
    const rawNotes = settlement.notes;

    if (/expense\s*cap|cap.*expense|capped/i.test(rawNotes)) {
      reasons.add("expense_cap_scope");
      const m = rawNotes.match(/[^.]*(?:expense\s*cap|cap.*expense|capped)[^.]*/i);
      if (m) evidence.push(`notes: "${m[0].trim()}"`);
    }
    if (/compli?mentary|comp ticket|comps|guest\s*list/i.test(rawNotes)) {
      reasons.add("comp_treatment");
      const m = rawNotes.match(/[^.]*(?:compli?mentary|comp ticket|comps|guest\s*list)[^.]*/i);
      if (m) evidence.push(`notes: "${m[0].trim()}"`);
    }
    if (/marketing|promo|promotion/i.test(rawNotes) && !reasons.has("marketing_recoup_treatment")) {
      reasons.add("marketing_recoup_treatment");
      const m = rawNotes.match(/[^.]*(?:marketing|promo)[^.]*/i);
      if (m) evidence.push(`notes: "${m[0].trim()}"`);
    }
    if (/bonus|threshold|sellout/i.test(rawNotes)) {
      reasons.add("bonus_threshold_earned_status");
      const m = rawNotes.match(/[^.]*(?:bonus|threshold|sellout)[^.]*/i);
      if (m) evidence.push(`notes: "${m[0].trim()}"`);
    }
    if (/hospitality|catering|hotel/i.test(rawNotes) && !reasons.has("hospitality_overage")) {
      reasons.add("hospitality_overage");
      const m = rawNotes.match(/[^.]*(?:hospitality|catering|hotel)[^.]*/i);
      if (m) evidence.push(`notes: "${m[0].trim()}"`);
    }
    if (/production|backline|sound|light/i.test(rawNotes) && !reasons.has("production_overage")) {
      reasons.add("production_overage");
      const m = rawNotes.match(/[^.]*(?:production|backline|sound|light)[^.]*/i);
      if (m) evidence.push(`notes: "${m[0].trim()}"`);
    }
    if (/conflict|disagree|differ|discrepan/i.test(rawNotes)) {
      reasons.add("source_terms_conflict");
      const m = rawNotes.match(/[^.]*(?:conflict|disagree|differ|discrepan)[^.]*/i);
      if (m) evidence.push(`notes: "${m[0].trim()}"`);
    }
    if (/recoup|advance/i.test(rawNotes) && reasons.size === 0) {
      reasons.add("recoup_amount_unclear");
      const m = rawNotes.match(/[^.]*(?:recoup|advance)[^.]*/i);
      if (m) evidence.push(`notes: "${m[0].trim()}"`);
    }
  }

  // ── 3. Internal notes scan ────────────────────────────────────────────────
  if (show.internalNotes) {
    const raw = show.internalNotes;
    if (/expense\s*cap|expense.*cap/i.test(raw) && !reasons.has("expense_cap_scope")) {
      reasons.add("expense_cap_scope");
      const m = raw.match(/[^.]*(?:expense\s*cap|expense.*cap)[^.]*/i);
      if (m) evidence.push(`internalNotes: "${m[0].trim()}"`);
    }
    if (/marketing.*dispute|dispute.*marketing/i.test(raw)) {
      reasons.add("marketing_recoup_treatment");
      const m = raw.match(/[^.]*(?:marketing.*dispute|dispute.*marketing)[^.]*/i);
      if (m) evidence.push(`internalNotes: "${m[0].trim()}"`);
    }
    if (/bonus.*dispute|dispute.*bonus/i.test(raw)) {
      reasons.add("bonus_threshold_earned_status");
      const m = raw.match(/[^.]*(?:bonus.*dispute|dispute.*bonus)[^.]*/i);
      if (m) evidence.push(`internalNotes: "${m[0].trim()}"`);
    }
  }

  // ── 4. Flag-based reasons ─────────────────────────────────────────────────
  for (const flag of openFlags) {
    if (flag.type === "bonus_threshold_unclear" || flag.type === "bonus_earned_status_unclear") {
      if (!reasons.has("bonus_threshold_earned_status")) {
        reasons.add("bonus_threshold_earned_status");
        if (flag.evidence) evidence.push(`flag(${flag.type}): "${flag.evidence}"`);
      }
    }
    if (flag.type === "tier_basis_unclear") {
      if (!reasons.has("unsupported_tier_ratchet_formula")) {
        reasons.add("unsupported_tier_ratchet_formula");
        if (flag.evidence) evidence.push(`flag(${flag.type}): "${flag.evidence}"`);
      }
    }
    if (flag.type === "expense_cap_unclear") {
      if (!reasons.has("expense_cap_scope")) {
        reasons.add("expense_cap_scope");
        if (flag.evidence) evidence.push(`flag(${flag.type}): "${flag.evidence}"`);
      }
    }
    if (flag.type === "source_terms_conflict") {
      if (!reasons.has("source_terms_conflict")) {
        reasons.add("source_terms_conflict");
        if (flag.evidence) evidence.push(`flag(${flag.type}): "${flag.evidence}"`);
      }
    }
  }

  // ── 5. Unsupported formula ────────────────────────────────────────────────
  if (hasUnsupportedFormula && (parsedTerms.formulaAdjustments ?? []).length > 0) {
    const types = parsedTerms.formulaAdjustments.map((f) => f.type ?? "unknown").join(", ");
    reasons.add("unsupported_tier_ratchet_formula");
    evidence.push(`formulaAdjustments present: [${types}]`);
  }

  // ── 6. Stale / lifecycle heuristic ───────────────────────────────────────
  // If revised without notes and no other reason found → likely stale
  if (reasons.size === 0) {
    const isRevised = settlement.status === "revised";
    const hasNoNotes = !settlement.notes && !show.internalNotes;
    if (isRevised && hasNoNotes) {
      reasons.add("stale_status_lifecycle");
      evidence.push("revised status with no notes — possible lifecycle artifact");
    }
  }

  // ── 7. Fallback ───────────────────────────────────────────────────────────
  if (reasons.size === 0) {
    reasons.add("unknown_insufficient_notes");
    evidence.push("no matching notes, recoups, or flags to infer reason");
  }

  return { reasons: [...reasons], evidence };
}

// ─── Recommended handling ─────────────────────────────────────────────────────

function inferHandling(
  disputeReasons: DisputeReason[],
  actionableGroups: AssumptionGroupType[],
  parsedTerms: ParsedDealTerms,
  hasUnsupportedFormula: boolean,
  openFlags: AmbiguityFlag[],
  disputedRecoups: Recoup[],
): { handling: Handling; rationale: string } {
  // Unsupported formula is a developer task
  if (disputeReasons.includes("unsupported_tier_ratchet_formula")) {
    return {
      handling: "formula_implementation",
      rationale: "Deal has formulaAdjustments (tier ratchet / post-formula step) the calculator cannot process; implement formula support first.",
    };
  }

  // Source terms conflict → re-parse first before assumptions can help
  if (disputeReasons.includes("source_terms_conflict")) {
    return {
      handling: "source_reparse",
      rationale: "Conflicting source documents; clarify authoritative source, then re-run LLM parse.",
    };
  }

  // Recoup-based disputes where the parsed terms already show unclear recoups
  // AND the recoup_treatment group is actionable → assumption can help
  const unclearRecoups = (parsedTerms.recoupRules ?? []).filter((r) => r.treatment === "unclear");
  const hasRecoupReason = disputeReasons.some((r) =>
    ["marketing_recoup_treatment", "hospitality_overage", "production_overage", "recoup_amount_unclear"].includes(r)
  );
  if (hasRecoupReason && unclearRecoups.length > 0 && actionableGroups.includes("recoup_treatment")) {
    return {
      handling: "ambiguity_assumption",
      rationale: `Disputed recoup has corresponding unclear recoup rule(s) in parsed terms; recoup_treatment assumption group is actionable.`,
    };
  }

  // Bonus dispute where bonus_basis is actionable
  if (disputeReasons.includes("bonus_threshold_earned_status") && actionableGroups.includes("bonus_basis")) {
    return {
      handling: "ambiguity_assumption",
      rationale: "Bonus threshold/status flag present and bonus_basis group is actionable (manual_bonus_override).",
    };
  }

  // Expense cap scope dispute AND expense_cap_scope is actionable
  if (disputeReasons.includes("expense_cap_scope") && actionableGroups.includes("expense_cap_scope")) {
    // expense_cap_scope is always shown but negotiated_expense_adjustment requires manual input
    return {
      handling: "manual_adjustment",
      rationale: "Expense cap scope is disputed; expense_cap_scope assumption group appears only when expense_cap_scope_unclear flag fires. Booker must select negotiated cap and enter value. Consider adding source note.",
    };
  }

  // Disputed recoups exist but no unclear recoups in parsed terms → missed by parser
  if (hasRecoupReason && disputedRecoups.length > 0 && unclearRecoups.length === 0) {
    return {
      handling: "manual_adjustment",
      rationale: "Disputed recoups present but parser found no unclear recoup rules — recoup treatment was assumed in parse. Manual adjustment or re-parse needed.",
    };
  }

  // Comp treatment
  if (disputeReasons.includes("comp_treatment")) {
    return {
      handling: "manual_adjustment",
      rationale: "Comp treatment dispute (countsTowardGross classification). Requires manual data correction on comp rows or a settlement note.",
    };
  }

  // Stale/lifecycle
  if (disputeReasons.includes("stale_status_lifecycle")) {
    return {
      handling: "dispute_workflow_only",
      rationale: "Revised status with no substantive dispute evidence — likely a lifecycle artifact; settle or void.",
    };
  }

  // Unknown
  return {
    handling: "manual_adjustment",
    rationale: "Insufficient evidence to determine specific dispute cause; manual review and settlement note required.",
  };
}

// ─── Formatting helpers ───────────────────────────────────────────────────────

function pct(n: number, d: number): string {
  if (d === 0) return "0.0%";
  return `${((n / d) * 100).toFixed(1)}%`;
}

function usd(n: number | null | undefined): string {
  if (n == null) return "n/a";
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function pad(s: string | number, w: number, right = false): string {
  const str = String(s);
  if (right) return str.padEnd(w);
  return str.padStart(w);
}

function tableRow(cells: (string | number)[], widths: number[], rightAlign: boolean[]): string {
  return cells.map((c, i) => rightAlign[i] ? pad(c, widths[i]) : pad(c, widths[i], true)).join("  ");
}

function hr(widths: number[]): string {
  return widths.map((w) => "─".repeat(w)).join("  ");
}

function wrap(text: string, maxLen = 90): string[] {
  if (!text) return [];
  const lines: string[] = [];
  let remaining = text.replace(/\s+/g, " ").trim();
  while (remaining.length > maxLen) {
    const cutAt = remaining.lastIndexOf(" ", maxLen);
    const breakAt = cutAt > 0 ? cutAt : maxLen;
    lines.push(remaining.slice(0, breakAt));
    remaining = remaining.slice(breakAt + 1);
  }
  if (remaining) lines.push(remaining);
  return lines;
}

// ─── Chunked IN query helper ──────────────────────────────────────────────────

async function chunkInArray<T>(
  ids: string[],
  chunkSize: number,
  queryFn: (chunk: string[]) => Promise<T[]>,
): Promise<T[]> {
  const results: T[] = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize);
    results.push(...(await queryFn(chunk)));
  }
  return results;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  console.log(`\naudit-disputed-deals  (past shows ≤ ${today})\n`);

  // ── 1. Load all past shows ────────────────────────────────────────────────
  const pastShows = await db
    .select({ show: shows })
    .from(shows)
    .where(lte(shows.date, today))
    .orderBy(asc(shows.date));

  const totalPast = pastShows.length;
  if (totalPast === 0) { console.log("No past shows found."); return; }

  const showIds = pastShows.map((r) => r.show.id);
  console.log(`  Loading data for ${totalPast} past shows…`);

  const CHUNK = 200;

  // ── 2. Batch-load related tables ─────────────────────────────────────────
  const [
    allDeals,
    allSettlements,
    allParsedTermsRows,
    allTicketSales,
    allExpenses,
    allComps,
    allVenues,
    allArtists,
  ] = await Promise.all([
    chunkInArray(showIds, CHUNK, (ids) =>
      db.select().from(deals).where(inArray(deals.showId, ids))),
    chunkInArray(showIds, CHUNK, (ids) =>
      db.select().from(settlements).where(inArray(settlements.showId, ids))),
    chunkInArray(showIds, CHUNK, (ids) =>
      db.select().from(parsedDealTermsTable).where(inArray(parsedDealTermsTable.showId, ids))),
    chunkInArray(showIds, CHUNK, (ids) =>
      db.select().from(ticketSales).where(inArray(ticketSales.showId, ids))),
    chunkInArray(showIds, CHUNK, (ids) =>
      db.select().from(expenses).where(inArray(expenses.showId, ids))),
    chunkInArray(showIds, CHUNK, (ids) =>
      db.select().from(comps).where(inArray(comps.showId, ids))),
    db.select().from(venues),
    db.select({ id: artists.id, name: artists.name }).from(artists),
  ]);

  // Index by showId
  const dealByShow       = new Map<string, Deal>();
  const settlementByShow = new Map<string, Settlement>();
  const parsedJsonByShow = new Map<string, string>();
  const ticketsByShow    = new Map<string, TicketSale[]>();
  const expensesByShow   = new Map<string, Expense[]>();
  const compsByShow      = new Map<string, Comp[]>();
  const venueById        = new Map<string, string>();   // id → name
  const venueCapById     = new Map<string, number>();   // id → capacity
  const artistById       = new Map<string, string>();   // id → name
  const showById         = new Map<string, typeof pastShows[0]["show"]>();

  for (const d of allDeals)          dealByShow.set(d.showId, d);
  for (const s of allSettlements)    settlementByShow.set(s.showId, s);
  for (const r of allParsedTermsRows) parsedJsonByShow.set(r.showId, r.termsJson);
  for (const t of allTicketSales)    { const a = ticketsByShow.get(t.showId) ?? []; a.push(t); ticketsByShow.set(t.showId, a); }
  for (const e of allExpenses)       { const a = expensesByShow.get(e.showId) ?? []; a.push(e); expensesByShow.set(e.showId, a); }
  for (const c of allComps)          { const a = compsByShow.get(c.showId) ?? []; a.push(c); compsByShow.set(c.showId, a); }
  for (const v of allVenues)         { venueById.set(v.id, v.name); venueCapById.set(v.id, v.capacity); }
  for (const a of allArtists)        artistById.set(a.id, a.name);
  for (const { show } of pastShows)  showById.set(show.id, show);

  // ── 3. Identify dispute-relevant shows ───────────────────────────────────
  console.log("  Identifying dispute-relevant shows…\n");

  const disputeAnalyses: DisputeAnalysis[] = [];

  for (const { show } of pastShows) {
    const settlement = settlementByShow.get(show.id);
    if (!settlement) continue;

    const deal = dealByShow.get(show.id);
    if (!deal) continue;

    // Parse recoups
    let recoups: Recoup[] = [];
    try { recoups = settlement.recoupsJson ? JSON.parse(settlement.recoupsJson) : []; } catch { /* */ }
    const disputedRecoups = recoups.filter((r) => r.status === "disputed");

    // Determine inclusion
    const isDisputed = settlement.status === "disputed";
    const isRevised  = settlement.status === "revised";
    const isPaidFinalizedWithDisputed =
      (settlement.status === "finalized" || settlement.status === "paid") &&
      disputedRecoups.length > 0;

    if (!isDisputed && !isRevised && !isPaidFinalizedWithDisputed) continue;

    const inclusionReason: DisputeAnalysis["inclusionReason"] = isDisputed
      ? "disputed_status"
      : isRevised
        ? "revised_status"
        : "paid_finalized_with_disputed_recoup";

    // ParsedDealTerms
    let parsedTerms: ParsedDealTerms;
    const storedJson = parsedJsonByShow.get(show.id);
    try {
      const candidate = storedJson ? JSON.parse(storedJson) : null;
      if (candidate && typeof candidate === "object" && "baseDeal" in candidate) {
        parsedTerms = candidate as ParsedDealTerms;
      } else {
        parsedTerms = parseLegacyDealToParsedTerms(deal);
      }
    } catch {
      parsedTerms = parseLegacyDealToParsedTerms(deal);
    }

    // Calculator baseline
    const result = calculateFromParsedTerms(parsedTerms, {
      ticketSales: ticketsByShow.get(show.id) ?? [],
      expenses:    expensesByShow.get(show.id) ?? [],
      comps:       compsByShow.get(show.id) ?? [],
      venueCapacity: venueCapById.get(show.venueId),
    });

    const hasUnsupportedFormula = (parsedTerms.formulaAdjustments ?? []).length > 0;

    // Ambiguity groups
    const groups = buildAssumptionGroups(parsedTerms);
    const actionableGroups: AssumptionGroupType[] = [];
    for (const entry of groups) {
      if (isGroupActionable(entry, parsedTerms)) actionableGroups.push(entry.group);
    }

    const openFlags         = (parsedTerms.ambiguityFlags ?? []).filter((f) => f.status === "open");
    const displayOnlyFlags  = getDisplayOnlyFlagTypes(openFlags);
    // expense_cap_scope is now flag-driven; all actionable groups are flag-triggered.
    const trueActionable    = actionableGroups; // no unconditional exclusions needed
    const hasAnyActionableFlag = trueActionable.length > 0;
    const hasOnlyDisplayOnly   = openFlags.length > 0 && !hasAnyActionableFlag;
    const noAmbiguityFlags     = openFlags.length === 0;

    const unclearRecoups = (parsedTerms.recoupRules ?? []).filter((r) => r.treatment === "unclear");

    // Infer dispute reason
    const { reasons, evidence } = inferDisputeReasons(
      settlement, show, deal, disputedRecoups, parsedTerms, openFlags, hasUnsupportedFormula,
    );

    // missedByParser: has settlement/recoup evidence of dispute but no parser flags
    const missedByParser =
      (disputedRecoups.length > 0 || (settlement.notes ?? "").length > 20) &&
      openFlags.length === 0 &&
      !hasUnsupportedFormula;

    // Recommended handling
    const { handling, rationale } = inferHandling(
      reasons, actionableGroups, parsedTerms, hasUnsupportedFormula, openFlags, disputedRecoups,
    );

    disputeAnalyses.push({
      showId: show.id,
      artistName: artistById.get(show.artistId) ?? "(unknown)",
      showDate: show.date,
      dealType: deal.dealType,
      venueName: venueById.get(show.venueId) ?? show.venueId,

      settlementStatus: settlement.status,
      grossBoxOffice: settlement.grossBoxOffice,
      netBoxOffice: settlement.netBoxOffice,
      totalExpenses: settlement.totalExpenses,
      totalToArtist: settlement.totalToArtist,
      settlementNotes: settlement.notes,
      internalNotes: show.internalNotes,
      signoffText: settlement.signoffText,

      dealNotes: deal.dealNotesFreetext,

      recoups,
      disputedRecoups,
      unclearRecoups,

      inclusionReason,

      openFlags,
      actionableGroups,
      displayOnlyFlagTypes: displayOnlyFlags,
      hasUnsupportedFormula,
      hasAnyActionableFlag,
      hasOnlyDisplayOnlyFlags: hasOnlyDisplayOnly,
      noAmbiguityFlags,
      missedByParser,

      calculatorTotalToArtist: result.totalToArtist,
      calculationSupported: result.supported,

      disputeReasons: reasons,
      disputeReasonEvidence: evidence,

      recommendedHandling: handling,
      handlingRationale: rationale,
    });
  }

  const total = disputeAnalyses.length;
  const totalDisputedStatus  = disputeAnalyses.filter((a) => a.inclusionReason === "disputed_status").length;
  const totalRevisedStatus   = disputeAnalyses.filter((a) => a.inclusionReason === "revised_status").length;
  const totalPaidWithDispute = disputeAnalyses.filter((a) => a.inclusionReason === "paid_finalized_with_disputed_recoup").length;

  if (total === 0) {
    console.log("No disputed/revised/paid-with-disputed-recoup shows found.");
    return;
  }

  // ════════════════════════════════════════════════════════════════════════════
  // A. DISPUTE SUMMARY
  // ════════════════════════════════════════════════════════════════════════════

  console.log("═".repeat(68));
  console.log("A. DISPUTE SUMMARY");
  console.log("═".repeat(68));

  const aRows: [string, number | string, string][] = [
    ["totalPastShows",                     totalPast, "100%"],
    ["---",                                "---",     "---"],
    ["disputedStatusShows",                totalDisputedStatus,  pct(totalDisputedStatus, totalPast)],
    ["revisedStatusShows",                 totalRevisedStatus,   pct(totalRevisedStatus, totalPast)],
    ["paidOrFinalizedWithDisputedRecoup",  totalPaidWithDispute, pct(totalPaidWithDispute, totalPast)],
    ["---",                                "---",     "---"],
    ["totalDisputeRelatedShows",           total,                pct(total, totalPast)],
  ];

  const aCols = [40, 8, 12];
  console.log("\n" + tableRow(["Metric", "Count", "% of past"], aCols, [false, true, true]));
  console.log(hr(aCols));
  for (const [label, count, p] of aRows) {
    if (label === "---") { console.log(hr(aCols)); continue; }
    console.log(tableRow([label, count, p], aCols, [false, true, true]));
  }

  // ════════════════════════════════════════════════════════════════════════════
  // B. DISPUTE REASON BREAKDOWN
  // ════════════════════════════════════════════════════════════════════════════

  console.log("\n" + "═".repeat(68));
  console.log("B. DISPUTE REASON BREAKDOWN");
  console.log("═".repeat(68));

  const reasonCounts = new Map<DisputeReason, string[]>();
  for (const a of disputeAnalyses) {
    for (const r of a.disputeReasons) {
      const arr = reasonCounts.get(r) ?? [];
      arr.push(a.showId);
      reasonCounts.set(r, arr);
    }
  }

  const bCols = [36, 7, 7, 30];
  console.log("\n" + tableRow(["Reason", "Shows", "Flags", "Example showIds"], bCols, [false, true, true, false]));
  console.log(hr(bCols));

  const sortedReasons = ([...reasonCounts.entries()] as [DisputeReason, string[]][])
    .sort((a, b) => b[1].length - a[1].length);

  for (const [reason, showIds_] of sortedReasons) {
    const examples = showIds_.slice(0, 3).join(", ");
    console.log(tableRow(
      [DISPUTE_REASON_LABELS[reason], showIds_.length, "", examples],
      bCols, [false, true, true, false],
    ));
  }

  // ════════════════════════════════════════════════════════════════════════════
  // C. AMBIGUITY COVERAGE FOR DISPUTED SHOWS
  // ════════════════════════════════════════════════════════════════════════════

  console.log("\n" + "═".repeat(68));
  console.log("C. AMBIGUITY COVERAGE FOR DISPUTED SHOWS");
  console.log("═".repeat(68));

  const withAnyFlag        = disputeAnalyses.filter((a) => a.openFlags.length > 0);
  const withActionable     = disputeAnalyses.filter((a) => a.hasAnyActionableFlag);
  const withDisplayOnly    = disputeAnalyses.filter((a) => a.hasOnlyDisplayOnlyFlags);
  const withNoFlag         = disputeAnalyses.filter((a) => a.noAmbiguityFlags);
  const withUnsuppFormula  = disputeAnalyses.filter((a) => a.hasUnsupportedFormula);
  const withMissedParser   = disputeAnalyses.filter((a) => a.missedByParser);

  const cRows: [string, number, string][] = [
    ["shows with any ambiguity flag",              withAnyFlag.length,       pct(withAnyFlag.length, total)],
    ["shows with actionable flag (non-exp-cap)",   withActionable.length,    pct(withActionable.length, total)],
    ["shows with only display-only flags",         withDisplayOnly.length,   pct(withDisplayOnly.length, total)],
    ["shows with no ambiguity flag",               withNoFlag.length,        pct(withNoFlag.length, total)],
    ["shows with unsupported formula adjustment",  withUnsuppFormula.length, pct(withUnsuppFormula.length, total)],
    ["missed by parser (dispute, no flags)",       withMissedParser.length,  pct(withMissedParser.length, total)],
  ];

  const cCols = [44, 7, 9];
  console.log("\n" + tableRow(["Category", "Count", "% of disp"], cCols, [false, true, true]));
  console.log(hr(cCols));
  for (const [label, count, p] of cRows) {
    console.log(tableRow([label, count, p], cCols, [false, true, true]));
  }

  // ════════════════════════════════════════════════════════════════════════════
  // D. RECOMMENDED PRODUCT HANDLING
  // ════════════════════════════════════════════════════════════════════════════

  console.log("\n" + "═".repeat(68));
  console.log("D. RECOMMENDED PRODUCT HANDLING");
  console.log("═".repeat(68));

  const handlingGroups = new Map<Handling, string[]>();
  for (const a of disputeAnalyses) {
    const arr = handlingGroups.get(a.recommendedHandling) ?? [];
    arr.push(a.showId);
    handlingGroups.set(a.recommendedHandling, arr);
  }

  const dCols = [42, 7, 30];
  console.log("\n" + tableRow(["Handling", "Count", "Example showIds"], dCols, [false, true, false]));
  console.log(hr(dCols));

  const handlingOrder: Handling[] = [
    "ambiguity_assumption", "manual_adjustment", "source_reparse",
    "formula_implementation", "dispute_workflow_only",
  ];
  for (const h of handlingOrder) {
    const ids = handlingGroups.get(h) ?? [];
    if (ids.length === 0) continue;
    const examples = ids.slice(0, 3).join(", ");
    console.log(tableRow([HANDLING_LABELS[h], ids.length, examples], dCols, [false, true, false]));
  }

  // ════════════════════════════════════════════════════════════════════════════
  // E. PER-SHOW DETAIL ROWS
  // ════════════════════════════════════════════════════════════════════════════

  console.log("\n" + "═".repeat(100));
  console.log("E. PER-SHOW DETAIL");
  console.log("═".repeat(100));

  for (const a of disputeAnalyses) {
    console.log("\n" + "─".repeat(100));
    console.log(`  ${a.showDate}  ${a.showId}  ${a.artistName.padEnd(24)}  ${a.dealType}  [${a.settlementStatus.toUpperCase()}]`);
    console.log(`  Venue: ${a.venueName}`);
    console.log(`  Inclusion: ${a.inclusionReason}`);
    console.log();

    // Financials
    console.log(`  Financials (settlement record):`);
    console.log(`    grossBoxOffice : ${usd(a.grossBoxOffice)}`);
    console.log(`    netBoxOffice   : ${usd(a.netBoxOffice)}`);
    console.log(`    totalExpenses  : ${usd(a.totalExpenses)}`);
    console.log(`    totalToArtist  : ${usd(a.totalToArtist)}  (calc baseline: ${usd(a.calculatorTotalToArtist)})`);
    if (!a.calculationSupported) console.log(`    ⚠  calculator returned unsupported for this show`);

    // Deal notes
    if (a.dealNotes) {
      console.log(`\n  Deal notes:`);
      for (const line of wrap(a.dealNotes, 88)) console.log(`    ${line}`);
    }

    // Recoups
    if (a.recoups.length > 0) {
      console.log(`\n  Recoups (settlement.recoupsJson):`);
      for (const r of a.recoups) {
        const marker = r.status === "disputed" ? "⚠ DISPUTED" : r.status === "withdrawn" ? "withdrawn" : "agreed";
        console.log(`    [${marker.padEnd(10)}] ${r.label.padEnd(36)} ${usd(r.amount).padStart(12)}  cat=${r.category}`);
      }
    } else {
      console.log(`\n  Recoups: none recorded`);
    }

    // Unclear recoups from parsed terms
    if (a.unclearRecoups.length > 0) {
      console.log(`\n  Unclear recoups in ParsedDealTerms:`);
      for (const r of a.unclearRecoups) {
        console.log(`    category=${r.category}  label="${r.label}"  amount=${r.amount ?? "unclear"}  treatment=unclear`);
      }
    }

    // Settlement notes
    if (a.settlementNotes) {
      console.log(`\n  Settlement notes:`);
      for (const line of wrap(a.settlementNotes, 88)) console.log(`    ${line}`);
    }
    if (a.internalNotes) {
      console.log(`\n  Internal notes:`);
      for (const line of wrap(a.internalNotes, 88)) console.log(`    ${line}`);
    }
    if (a.signoffText) {
      console.log(`\n  Signoff text:`);
      for (const line of wrap(a.signoffText, 88)) console.log(`    ${line}`);
    }

    // Ambiguity flags
    console.log(`\n  Ambiguity flags (open): ${a.openFlags.length === 0 ? "none" : ""}`);
    for (const f of a.openFlags) {
      const reg = AMBIGUITY_TYPE_REGISTRY[f.type as AmbiguityType];
      const group = reg?.assumptionGroup ?? "display-only";
      const wired = group !== "display-only" && GROUP_CALC_WIRED[group as AssumptionGroupType] ? "✅" : "❌";
      console.log(`    ${wired} ${f.type}  → group=${group}`);
      if (f.evidence) {
        for (const line of wrap(`    evidence: "${f.evidence}"`, 88)) console.log(`    ${line}`);
      }
    }
    if (a.hasUnsupportedFormula) {
      console.log(`    ⚠ formulaAdjustments present — calculator ignores them`);
    }

    // All actionable groups are now flag-driven
    const trueActionable = a.actionableGroups;
    if (trueActionable.length > 0) {
      console.log(`\n  Actionable assumption groups: ${trueActionable.join(", ")}`);
    }

    // Dispute reason + evidence
    console.log(`\n  Inferred dispute reason(s): ${a.disputeReasons.map((r) => DISPUTE_REASON_LABELS[r]).join(" | ")}`);
    if (a.disputeReasonEvidence.length > 0) {
      console.log(`  Evidence:`);
      for (const ev of a.disputeReasonEvidence) {
        for (const line of wrap(ev, 86)) console.log(`    ${line}`);
      }
    }
    if (a.missedByParser) {
      console.log(`  ⚠ MISSED BY PARSER: dispute evidence present but no ambiguity flags generated`);
    }

    // Recommended handling
    console.log(`\n  Recommended: ${HANDLING_LABELS[a.recommendedHandling].toUpperCase()}`);
    for (const line of wrap(a.handlingRationale, 88)) console.log(`    ${line}`);
  }

  console.log("\n" + "─".repeat(100));
  console.log(`\naudit-disputed-deals: done. ${total} dispute-related shows found out of ${totalPast} past shows.\n`);

  await client.close();
}

main().catch((err) => {
  console.error("\naudit-disputed-deals: fatal error\n", err);
  process.exit(1);
});
