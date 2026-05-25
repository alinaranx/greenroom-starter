/**
 * audit-settlement-coverage
 *
 * Analyses every past show in the seeded dataset and reports:
 *   A. Summary table — supported / actionable / display-only rates
 *   B. Breakdown by deal type
 *   C. Breakdown by ambiguity type
 *   D. Breakdown by assumption group
 *   E. 5 example shows per category
 *
 * "Actionable" definition (conservative):
 *   A show has actionable assumptions if and only if it has at least one
 *   assumption group that:
 *     1. Renders at least one non-hidden option
 *     2. That option is NOT the calculator's silent default (i.e. selecting it
 *        would change the resolved assumptions vs. the no-selection baseline)
 *     3. The resolver actually sets a ResolvedAssumptions field for it
 *     4. The calculator actually READS that field and it can change totalToArtist
 *        or an intermediate calculation step
 *
 * Display-only ambiguity flags (assumptionGroup = null per registry):
 *   deal_type_conflict, source_terms_conflict, missing_required_deal_value,
 *   tier_basis_unclear, recoup_amount_unclear, formula_adjustment_unsupported
 *
 * Run:
 *   npx tsx scripts/audit-settlement-coverage.ts
 */

import { db, client } from "@/db/index";
import {
  shows,
  deals,
  ticketSales,
  expenses,
  comps,
  parsedDealTermsTable,
  venues,
} from "@/db/schema";
import type {
  Expense,
  TicketSale,
  Comp,
  Deal,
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

// ─── Replicated constants from worksheet.tsx ──────────────────────────────────

/**
 * Per-flag option filter: each flag type restricts which options from its group
 * are visible. Undefined = show all non-hidden options.
 */
const FLAG_VISIBLE_OPTIONS: Partial<Record<AmbiguityType, readonly string[]>> = {
  percentage_value_conflict: ["manual_percentage"],
  guarantee_amount_conflict: ["manual_guarantee_amount"],
  expense_cap_unclear:       ["manual_expense_cap"],
  hospitality_cap_unclear:   ["manual_hospitality_cap"],
  bonus_threshold_unclear:   ["manual_bonus_override"],
};

/**
 * Default option per group — the one the calculator uses when no selection is made.
 * Selecting the default is a no-op; only non-default options are "actionable".
 */
const DEFAULT_OPTION: Partial<Record<AssumptionGroupType, string>> = {
  recoup_treatment:      "exclude_recoup",
  expense_adjustment:    "use_recorded_expenses",
  comp_gross_adjustment: "use_recorded_comp_flags",
  bonus_stacking:        "allow_stacking",
  expense_cap_scope:     "all_expenses",
};

/** Recoup treatment options available per recoup category. */
const RECOUP_OPTIONS_BY_CATEGORY: Record<string, readonly string[]> = {
  marketing:           ["exclude_recoup", "include_in_expense_cap",     "deduct_full_recoup"],
  hospitality_overage: ["exclude_recoup", "include_in_hospitality_cap", "deduct_full_recoup"],
  production_overage:  ["exclude_recoup", "include_in_expense_cap",     "deduct_full_recoup"],
  prior_advance:       ["exclude_recoup",                                "deduct_full_recoup"],
  damages:             ["exclude_recoup",                                "deduct_full_recoup"],
  other:               ["exclude_recoup", "include_in_expense_cap",     "deduct_full_recoup"],
};

// ─── Conservative calculator-read whitelist ───────────────────────────────────

/**
 * Whether the calculator actually reads the ResolvedAssumptions field(s) set
 * by this group. Groups where the calculator never reads the resolved field are
 * non-actionable regardless of what the UI shows.
 *
 * tier_basis: resolvedAssumptions.tierBasisOverride is set but NEVER read by
 *   calculateFromParsedTerms or any sub-function. Confirmed false.
 * percentage_basis: only reads resolved.percentageBasisOverride for vs deals.
 *   True for vs deals; for non-vs it would be a no-op, but the flag only fires
 *   for vs deals so we mark it true at the group level.
 */
const GROUP_CALC_WIRED: Record<AssumptionGroupType, boolean> = {
  recoup_treatment:           true,
  expense_adjustment:         true,
  expense_cap_scope:          true,
  comp_gross_adjustment:      true,
  bonus_basis:                true,
  bonus_stacking:             true,
  tier_basis:                 false, // tierBasisOverride never read by calculator
  percentage_basis:           true,
  manual_deal_value_override: true,
};

// ─── Types ────────────────────────────────────────────────────────────────────

type ShowAnalysis = {
  showId: string;
  artistName: string;
  showDate: string;
  dealType: string;

  // Parsed terms source
  parsedTermsSource: "llm" | "db-adapter" | "legacy-fallback";

  // Calculation
  calculationSupported: boolean;       // result.supported === true
  hasUnsupportedFormula: boolean;      // formulaAdjustments.length > 0
  hasUnsupportedVsUpside: boolean;     // vs deal with tiered/walkout upside
  hasMissingRequiredValue: boolean;    // missing_required_deal_value flag open
  totalToArtist: number;

  // Ambiguity flags
  openFlags: AmbiguityFlag[];
  hasAnyOpenFlag: boolean;
  hasActionableGroup: boolean;         // has actionable assumption group
  hasDisplayOnlyFlagOnly: boolean;     // has open flags but none actionable
  actionableGroups: AssumptionGroupType[];
  displayOnlyFlagTypes: AmbiguityType[];

  // Warnings
  warnings: string[];
};

// ─── Build assumption groups (mirrors worksheet.tsx logic) ────────────────────

type GroupEntry = {
  group: AssumptionGroupType;
  flags: AmbiguityFlag[];
  visibleOptionIds: Set<string> | undefined;
};

function buildAssumptionGroups(parsedTerms: ParsedDealTerms): GroupEntry[] {
  const seen = new Set<AssumptionGroupType>();
  const groups: GroupEntry[] = [];

  for (const flag of (parsedTerms.ambiguityFlags ?? [])) {
    if (flag.status !== "open") continue;

    // Use registry as authoritative source for assumptionGroup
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

  // Override recoup_treatment visibleOptionIds by category
  const recoupEntry = groups.find((x) => x.group === "recoup_treatment");
  if (recoupEntry) {
    const unclearCategories = new Set(
      parsedTerms.recoupRules
        .filter((r) => r.treatment === "unclear")
        .map((r) => r.category),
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

// ─── Actionability check ──────────────────────────────────────────────────────

/**
 * Returns true if this assumption group has at least one visible, non-hidden
 * option that, when selected with a value, would change the calculator output
 * vs. the no-selection baseline.
 *
 * Conservative: when in doubt, returns false.
 */
function isGroupActionable(
  entry: GroupEntry,
  parsedTerms: ParsedDealTerms,
): boolean {
  const { group, visibleOptionIds } = entry;

  // Group must be wired to the calculator at all
  if (!GROUP_CALC_WIRED[group]) return false;

  const allOptions = ASSUMPTION_REGISTRY[group];
  const defaultId = DEFAULT_OPTION[group];

  // Visible = not hidden AND in visibleOptionIds (if set)
  const visibleOptions = allOptions.filter(
    (o) => !o.hidden && (!visibleOptionIds || visibleOptionIds.has(o.id)),
  );
  if (visibleOptions.length === 0) return false;

  // Non-default options are the ones that can change the calculation
  const nonDefaultOptions = visibleOptions.filter((o) => o.id !== defaultId);

  // Special conditions per group:

  // tier_basis: already excluded by GROUP_CALC_WIRED

  // recoup_treatment: only actionable when unclear recoups actually exist
  if (group === "recoup_treatment") {
    const hasUnclearRecoups = parsedTerms.recoupRules.some(
      (r) => r.treatment === "unclear",
    );
    if (!hasUnclearRecoups) return false;
    // Non-default options: include_in_expense_cap, include_in_hospitality_cap, deduct_full_recoup
    return nonDefaultOptions.length > 0;
  }

  // bonus_stacking: only changes result when there are multiple bonus rules
  if (group === "bonus_stacking") {
    if (parsedTerms.bonusRules.length < 2) return false;
    return nonDefaultOptions.length > 0;
  }

  // bonus_basis: manual_bonus_override works universally;
  // basis options only work for capacity_threshold_bonus with unclear basis
  if (group === "bonus_basis") {
    if (visibleOptions.some((o) => o.id === "manual_bonus_override")) return true;
    const hasUnclearCapacityBonus = parsedTerms.bonusRules.some(
      (r) => r.type === "capacity_threshold_bonus" && r.capacityBasis === "unclear",
    );
    return hasUnclearCapacityBonus && nonDefaultOptions.length > 0;
  }

  // expense_cap_scope: only shown when expense_cap_scope_unclear flag fires.
  // 'all_expenses' is default (no-op). 'negotiated_expense_adjustment' changes result.
  if (group === "expense_cap_scope") {
    return visibleOptions.some((o) => o.id === "negotiated_expense_adjustment");
  }

  // percentage_basis: only changes result for vs deals
  if (group === "percentage_basis") {
    return parsedTerms.baseDeal.dealType === "vs";
  }

  // expense_adjustment: any non-default option changes the expense base
  // comp_gross_adjustment: any non-default option changes gross basis
  // manual_deal_value_override: any visible option (all require manual value) can change result
  return nonDefaultOptions.length > 0;
}

// ─── Display-only flag detection ──────────────────────────────────────────────

function getDisplayOnlyFlagTypes(flags: AmbiguityFlag[]): AmbiguityType[] {
  const out: AmbiguityType[] = [];
  for (const flag of flags) {
    if (flag.status !== "open") continue;
    const registryEntry = AMBIGUITY_TYPE_REGISTRY[flag.type as AmbiguityType];
    if (!registryEntry?.assumptionGroup) {
      out.push(flag.type as AmbiguityType);
    }
  }
  return out;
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
    const rows = await queryFn(chunk);
    results.push(...rows);
  }
  return results;
}

// ─── Formatting ───────────────────────────────────────────────────────────────

function pct(n: number, d: number): string {
  if (d === 0) return "0.0%";
  return `${((n / d) * 100).toFixed(1)}%`;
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

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  console.log(`\naudit-settlement-coverage  (past shows ≤ ${today})\n`);

  // ── 1. Load all past shows ────────────────────────────────────────────────
  const pastShows = await db
    .select({ show: shows })
    .from(shows)
    .where(lte(shows.date, today))
    .orderBy(asc(shows.date));

  const totalPast = pastShows.length;
  if (totalPast === 0) {
    console.log("No past shows found.");
    return;
  }

  const showIds = pastShows.map((r) => r.show.id);
  console.log(`  Loading data for ${totalPast} past shows…`);

  // ── 2. Batch-load all related tables ─────────────────────────────────────
  const CHUNK = 200;

  const [allDeals, allTicketSales, allExpenses, allComps, allParsedTermsRows, allVenues, allArtists] =
    await Promise.all([
      chunkInArray(showIds, CHUNK, (ids) =>
        db.select().from(deals).where(inArray(deals.showId, ids)),
      ),
      chunkInArray(showIds, CHUNK, (ids) =>
        db.select().from(ticketSales).where(inArray(ticketSales.showId, ids)),
      ),
      chunkInArray(showIds, CHUNK, (ids) =>
        db.select().from(expenses).where(inArray(expenses.showId, ids)),
      ),
      chunkInArray(showIds, CHUNK, (ids) =>
        db.select().from(comps).where(inArray(comps.showId, ids)),
      ),
      chunkInArray(showIds, CHUNK, (ids) =>
        db.select().from(parsedDealTermsTable).where(inArray(parsedDealTermsTable.showId, ids)),
      ),
      db.select().from(venues),
      // Load artists for display names
      (async () => {
        const { artists } = await import("@/db/schema");
        return db.select({ id: artists.id, name: artists.name }).from(artists);
      })(),
    ]);

  // Group by showId
  const dealsByShow = new Map<string, Deal>();
  for (const d of allDeals) dealsByShow.set(d.showId, d);

  const ticketsByShow = new Map<string, TicketSale[]>();
  for (const t of allTicketSales) {
    const arr = ticketsByShow.get(t.showId) ?? [];
    arr.push(t);
    ticketsByShow.set(t.showId, arr);
  }

  const expensesByShow = new Map<string, Expense[]>();
  for (const e of allExpenses) {
    const arr = expensesByShow.get(e.showId) ?? [];
    arr.push(e);
    expensesByShow.set(e.showId, arr);
  }

  const compsByShow = new Map<string, Comp[]>();
  for (const c of allComps) {
    const arr = compsByShow.get(c.showId) ?? [];
    arr.push(c);
    compsByShow.set(c.showId, arr);
  }

  const parsedTermsRowByShow = new Map<string, string>();
  for (const r of allParsedTermsRows) parsedTermsRowByShow.set(r.showId, r.termsJson);

  const venueById = new Map<string, number>();
  for (const v of allVenues) venueById.set(v.id, v.capacity);

  const artistById = new Map<string, string>();
  for (const a of allArtists) artistById.set(a.id, a.name);

  // ── 3. Analyse each show ─────────────────────────────────────────────────
  console.log("  Running calculator and assumption analysis…");

  const analyses: ShowAnalysis[] = [];
  let noiseCount = 0;

  for (const { show } of pastShows) {
    const deal = dealsByShow.get(show.id);
    if (!deal) {
      noiseCount++;
      continue; // no deal row — skip (shouldn't happen in seeded data)
    }

    const showTicketSales = ticketsByShow.get(show.id) ?? [];
    const showExpenses = expensesByShow.get(show.id) ?? [];
    const showComps = compsByShow.get(show.id) ?? [];
    const venueCapacity = venueById.get(show.venueId);
    const artistName = artistById.get(show.artistId) ?? "(unknown)";

    // Determine ParsedDealTerms
    let parsedTerms: ParsedDealTerms;
    let parsedTermsSource: ShowAnalysis["parsedTermsSource"];

    const storedJson = parsedTermsRowByShow.get(show.id);
    if (storedJson) {
      try {
        const candidate = JSON.parse(storedJson);
        if (candidate && typeof candidate === "object" && "baseDeal" in candidate) {
          parsedTerms = candidate as ParsedDealTerms;
          parsedTermsSource =
            typeof parsedTerms.generatedBy === "string" &&
            parsedTerms.generatedBy.startsWith("llm")
              ? "llm"
              : "db-adapter";
        } else {
          throw new Error("bad shape");
        }
      } catch {
        parsedTerms = parseLegacyDealToParsedTerms(deal);
        parsedTermsSource = "legacy-fallback";
      }
    } else {
      parsedTerms = parseLegacyDealToParsedTerms(deal);
      parsedTermsSource = "legacy-fallback";
    }

    // Run calculator (no assumptions — default baseline)
    const result = calculateFromParsedTerms(parsedTerms, {
      ticketSales: showTicketSales,
      expenses: showExpenses,
      comps: showComps,
      venueCapacity,
    });

    const hasUnsupportedFormula = parsedTerms.formulaAdjustments.length > 0;
    const hasUnsupportedVsUpside =
      parsedTerms.baseDeal.dealType === "vs" &&
      (parsedTerms.baseDeal.upside.type === "tiered_percentage_of_net" ||
        parsedTerms.baseDeal.upside.type === "tiered_percentage_of_gross" ||
        parsedTerms.baseDeal.upside.type === "walkout_pot");
    const hasMissingRequiredValue = parsedTerms.ambiguityFlags.some(
      (f) => f.type === "missing_required_deal_value" && f.status === "open",
    );

    // Build assumption groups
    const assumptionGroups = buildAssumptionGroups(parsedTerms);

    // Check actionability
    const actionableGroups: AssumptionGroupType[] = [];
    for (const entry of assumptionGroups) {
      if (isGroupActionable(entry, parsedTerms)) {
        actionableGroups.push(entry.group);
      }
    }
    const hasActionableGroup = actionableGroups.length > 0;

    // Open flags
    const openFlags = parsedTerms.ambiguityFlags.filter((f) => f.status === "open");
    const displayOnlyFlagTypes = getDisplayOnlyFlagTypes(openFlags);

    // Display-only-only: has open flags but no actionable group
    // (Excluding the always-shown expense_cap_scope for vs/pct_net/door, which
    // counts as actionable by itself via negotiated_expense_adjustment.)
    const hasDisplayOnlyFlagOnly =
      openFlags.length > 0 && !hasActionableGroup;

    analyses.push({
      showId: show.id,
      artistName,
      showDate: show.date,
      dealType: deal.dealType,
      parsedTermsSource,
      calculationSupported: result.supported,
      hasUnsupportedFormula,
      hasUnsupportedVsUpside,
      hasMissingRequiredValue,
      totalToArtist: result.totalToArtist,
      openFlags,
      hasAnyOpenFlag: openFlags.length > 0,
      hasActionableGroup,
      hasDisplayOnlyFlagOnly,
      actionableGroups,
      displayOnlyFlagTypes,
      warnings: result.warnings.map((w) => w.type),
    });
  }

  if (noiseCount > 0) {
    console.log(`  ⚠  Skipped ${noiseCount} shows with no deal row`);
  }

  const total = analyses.length;

  // ── 4. Compute summary metrics ────────────────────────────────────────────

  const supported    = analyses.filter((a) => a.calculationSupported);
  const unsupported  = analyses.filter((a) => !a.calculationSupported);
  const actionable   = analyses.filter((a) => a.hasActionableGroup);
  const displayOnly  = analyses.filter((a) => a.hasDisplayOnlyFlagOnly);
  const unsuppForm   = analyses.filter((a) => a.hasUnsupportedFormula);
  const noAmbiguitySupported = analyses.filter(
    (a) => a.calculationSupported && a.openFlags.length === 0,
  );

  // ── A. Summary table ──────────────────────────────────────────────────────
  console.log("\n" + "═".repeat(60));
  console.log("A. SUMMARY");
  console.log("═".repeat(60));

  // Derived counts for new metrics
  // expense_cap_scope is now flag-driven only (not unconditionally shown), so
  // surfaceActionableAssumptionRate == trueFlagDrivenActionableRate.
  const formulaCompleteShows = total - unsuppForm.length;

  const sumRows: [string, number | string, string][] = [
    // ── Raw counts ─────────────────────────────────────────────────────────
    ["totalPastShows",               total,                      "100%"],
    ["unsupportedFormulaShows",      unsuppForm.length,          pct(unsuppForm.length, total)],
    ["actionableAssumptionShows",    actionable.length,          pct(actionable.length, total)],
    ["displayOnlyAmbiguityShows",    displayOnly.length,         pct(displayOnly.length, total)],
    ["noAmbiguityButSupportedShows", noAmbiguitySupported.length,pct(noAmbiguitySupported.length, total)],
    // ── Derived rates ──────────────────────────────────────────────────────
    ["---",                          "---",                      "---"],
    ["baseCalculationSupportRate",   `${supported.length}/${total}`,    pct(supported.length, total)],
    ["formulaSupportRateIfComplete", `${formulaCompleteShows}/${total}`, pct(formulaCompleteShows, total)],
    // expense_cap_scope is now flag-driven; surface == flag-driven actionable rate.
    ["flagDrivenActionableRate",     `${actionable.length}/${total}`,    pct(actionable.length, total)],
  ];

  const colW = [38, 12, 10];
  console.log("\n" + tableRow(["Metric", "Count", "% of past"], colW, [false, true, true]));
  console.log(hr(colW));
  for (const [label, count, p] of sumRows) {
    if (label === "---") { console.log(hr(colW)); continue; }
    console.log(tableRow([label, count, p], colW, [false, true, true]));
  }

  // Source breakdown
  const llmCount    = analyses.filter((a) => a.parsedTermsSource === "llm").length;
  const adapterCount = analyses.filter((a) => a.parsedTermsSource === "db-adapter").length;
  const legacyCount  = analyses.filter((a) => a.parsedTermsSource === "legacy-fallback").length;
  console.log(`\n  ParsedDealTerms source:  llm=${llmCount}  db-adapter=${adapterCount}  legacy-fallback=${legacyCount}`);

  // Unsupported breakdown
  const missingReq = analyses.filter((a) => a.hasMissingRequiredValue).length;
  const badUpside  = analyses.filter((a) => a.hasUnsupportedVsUpside).length;
  console.log(`  Unsupported reason:  missing_required_deal_value=${missingReq}  unsupported_vs_upside=${badUpside}`);
  const formulaAdjOnly = unsuppForm.filter((a) => a.calculationSupported).length;
  console.log(`  Formula adjustments (base formula still runs): ${formulaAdjOnly}  (included in supported count)`);

  // ── B. Breakdown by deal type ─────────────────────────────────────────────
  console.log("\n" + "═".repeat(78));
  console.log("B. BREAKDOWN BY DEAL TYPE");
  console.log("═".repeat(78));

  const dealTypes = ["flat", "percentage_of_gross", "percentage_of_net", "vs", "door"];
  const bCols = [26, 7, 18, 24, 14, 16];
  console.log("\n" + tableRow(
    ["dealType", "total", "calcSupported", "actionableAssumptions", "displayOnly", "unsuppFormula"],
    bCols, [false, true, true, true, true, true],
  ));
  console.log(hr(bCols));

  for (const dt of dealTypes) {
    const rows = analyses.filter((a) => a.dealType === dt);
    if (rows.length === 0) continue;
    const dtSupported   = rows.filter((a) => a.calculationSupported).length;
    const dtActionable  = rows.filter((a) => a.hasActionableGroup).length;
    const dtDisplayOnly = rows.filter((a) => a.hasDisplayOnlyFlagOnly).length;
    const dtUnsuppForm  = rows.filter((a) => a.hasUnsupportedFormula).length;
    console.log(tableRow(
      [dt, rows.length,
        `${dtSupported} (${pct(dtSupported, rows.length)})`,
        `${dtActionable} (${pct(dtActionable, rows.length)})`,
        `${dtDisplayOnly} (${pct(dtDisplayOnly, rows.length)})`,
        `${dtUnsuppForm} (${pct(dtUnsuppForm, rows.length)})`,
      ],
      bCols, [false, true, false, false, false, false],
    ));
  }

  // ── C. Breakdown by ambiguity type ───────────────────────────────────────
  console.log("\n" + "═".repeat(78));
  console.log("C. BREAKDOWN BY AMBIGUITY TYPE (open flags only)");
  console.log("═".repeat(78));

  // Conservative actionability per flag type:
  //   A flag is "actionable" if its assumptionGroup (registry) is non-null AND
  //   GROUP_CALC_WIRED[group] === true AND there is at least one non-default,
  //   non-hidden option visible for this flag type.
  // "display-only" = assumptionGroup is null in registry
  // "no-op" = assumptionGroup non-null but GROUP_CALC_WIRED === false (tier_basis)

  type FlagStats = {
    totalFlags: number;       // total open flags of this type
    actionableCount: number;  // shows where this flag is in an actionable group
    displayOnlyCount: number; // shows where this flag is display-only
    noOpCount: number;        // shows where this flag has a group but the group is calc-unwired
    hiddenOnlyCount: number;  // shows where the only options are hidden
  };

  const flagStats = new Map<AmbiguityType, FlagStats>();

  const initFlag = (type: AmbiguityType) =>
    flagStats.set(type, { totalFlags: 0, actionableCount: 0, displayOnlyCount: 0, noOpCount: 0, hiddenOnlyCount: 0 });

  // Initialize all known types
  const allAmbiguityTypes = Object.keys(AMBIGUITY_TYPE_REGISTRY) as AmbiguityType[];
  for (const t of allAmbiguityTypes) initFlag(t);

  for (const a of analyses) {
    for (const flag of a.openFlags) {
      const type = flag.type as AmbiguityType;
      if (!flagStats.has(type)) initFlag(type);
      const stats = flagStats.get(type)!;
      stats.totalFlags++;

      const registryEntry = AMBIGUITY_TYPE_REGISTRY[type];
      const group = registryEntry?.assumptionGroup ?? null;

      if (!group) {
        stats.displayOnlyCount++;
        continue;
      }

      if (!GROUP_CALC_WIRED[group]) {
        stats.noOpCount++;
        continue;
      }

      // Check if this flag produces any visible, non-hidden, non-default option
      const flagAllowed = FLAG_VISIBLE_OPTIONS[type];
      const allOptions = ASSUMPTION_REGISTRY[group];
      const defaultId = DEFAULT_OPTION[group];
      const visibleOptions = allOptions.filter(
        (o) => !o.hidden && (!flagAllowed || flagAllowed.includes(o.id)),
      );
      const nonDefaultVisible = visibleOptions.filter((o) => o.id !== defaultId);

      if (visibleOptions.length > 0 && nonDefaultVisible.length === 0) {
        // All visible options are the default → no-op
        stats.noOpCount++;
      } else if (visibleOptions.length === 0) {
        stats.hiddenOnlyCount++;
      } else {
        stats.actionableCount++;
      }
    }
  }

  const cCols = [30, 12, 15, 15, 10, 12];
  console.log("\n" + tableRow(
    ["ambiguityType", "totalFlags", "actionable", "displayOnly", "noOp", "hiddenOnly"],
    cCols, [false, true, true, true, true, true],
  ));
  console.log(hr(cCols));

  const sortedFlagTypes = allAmbiguityTypes
    .filter((t) => (flagStats.get(t)?.totalFlags ?? 0) > 0)
    .sort((a, b) => (flagStats.get(b)!.totalFlags) - (flagStats.get(a)!.totalFlags));

  for (const type of sortedFlagTypes) {
    const s = flagStats.get(type)!;
    console.log(tableRow(
      [type, s.totalFlags, s.actionableCount, s.displayOnlyCount, s.noOpCount, s.hiddenOnlyCount],
      cCols, [false, true, true, true, true, true],
    ));
  }

  // ── D. Breakdown by assumption group ─────────────────────────────────────
  console.log("\n" + "═".repeat(78));
  console.log("D. BREAKDOWN BY ASSUMPTION GROUP");
  console.log("═".repeat(78));
  console.log("  Conservative whitelist applied. Only groups where GROUP_CALC_WIRED = true are actionable.");
  console.log("  Visible/hidden counts are registry-level (before per-flag filtering).\n");

  const groupTypes = Object.keys(ASSUMPTION_REGISTRY) as AssumptionGroupType[];
  const dCols = [26, 10, 11, 18, 10];
  console.log(tableRow(
    ["assumptionGroup", "visible", "hidden", "calcReadsResolved", "showCount"],
    dCols, [false, true, true, false, true],
  ));
  console.log(hr(dCols));

  for (const group of groupTypes) {
    const options = ASSUMPTION_REGISTRY[group];
    const visibleCount = options.filter((o) => !o.hidden).length;
    const hiddenCount  = options.filter((o) => !!o.hidden).length;
    const wired        = GROUP_CALC_WIRED[group] ? "✅ yes" : "❌ no (no-op)";
    const actionableShowCount = analyses.filter((a) => a.actionableGroups.includes(group)).length;

    console.log(tableRow(
      [group, visibleCount, hiddenCount, wired, actionableShowCount],
      dCols, [false, true, true, false, true],
    ));
  }

  console.log(`\n  expense_cap_scope: now flag-driven (expense_cap_scope_unclear) — not shown unconditionally.`);
  console.log(`  tier_basis: shown when tier_ratchet present, but ❌ calc never reads tierBasisOverride.`);

  // ── E. Example shows ─────────────────────────────────────────────────────
  console.log("\n" + "═".repeat(78));
  console.log("E. EXAMPLE SHOWS (5 per category)");
  console.log("═".repeat(78));

  function printExamples(label: string, rows: ShowAnalysis[], limit = 5) {
    console.log(`\n  ── ${label} ──`);
    if (rows.length === 0) {
      console.log("    (none)");
      return;
    }
    for (const r of rows.slice(0, limit)) {
      const flagSummary = r.openFlags.length > 0
        ? r.openFlags.map((f) => f.type).slice(0, 3).join(", ") +
          (r.openFlags.length > 3 ? ` +${r.openFlags.length - 3} more` : "")
        : "no flags";
      const groupSummary = r.actionableGroups.length > 0
        ? r.actionableGroups.join(", ")
        : "no groups";
      console.log(`    ${r.showDate}  ${r.showId.slice(0, 30).padEnd(30)}  ${r.dealType.padEnd(20)}  ${r.artistName.slice(0, 24).padEnd(24)}`);
      console.log(`       flags: ${flagSummary}`);
      if (r.actionableGroups.length > 0) {
        console.log(`       actionable groups: ${groupSummary}`);
      }
    }
  }

  printExamples(
    "Calculation supported + actionable assumptions",
    analyses.filter((a) => a.calculationSupported && a.hasActionableGroup),
  );

  printExamples(
    "Calculation supported + no actionable assumptions",
    analyses.filter((a) => a.calculationSupported && !a.hasActionableGroup),
  );

  printExamples(
    "Calculation unsupported",
    analyses.filter((a) => !a.calculationSupported),
  );

  printExamples(
    "Display-only ambiguity only (flags present, none actionable)",
    analyses.filter((a) => a.hasDisplayOnlyFlagOnly),
  );

  printExamples(
    "Unsupported formula adjustment (base formula still ran)",
    analyses.filter((a) => a.hasUnsupportedFormula && a.calculationSupported),
  );

  // ── F. Actionable group breakdown (what's driving actionability) ──────────
  console.log("\n" + "═".repeat(60));
  console.log("F. ACTIONABLE GROUP COMPOSITION");
  console.log("   (What drives actionableAssumptionShows)");
  console.log("═".repeat(60));
  console.log();

  const groupDrivers = new Map<AssumptionGroupType, number>();
  for (const a of actionable) {
    for (const g of a.actionableGroups) {
      groupDrivers.set(g, (groupDrivers.get(g) ?? 0) + 1);
    }
  }

  // All groups are now flag-driven; expense_cap_scope only appears for expense_cap_scope_unclear.
  const sortedDrivers = [...groupDrivers.entries()].sort((a, b) => b[1] - a[1]);
  for (const [g, count] of sortedDrivers) {
    console.log(`  ${g.padEnd(30)}  ${String(count).padStart(5)} shows`);
  }
  console.log();
  console.log(`  Total actionable: ${actionable.length} shows (${pct(actionable.length, total)} of past shows)`);

  console.log("\naudit-settlement-coverage: done.\n");
}

main()
  .catch((err) => {
    console.error("audit-settlement-coverage: fatal error\n", err);
    process.exit(1);
  })
  .finally(() => client.close());
