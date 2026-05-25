/**
 * audit-recoup-source-coverage
 *
 * Read-only audit of all past shows that have recoup rows in settlements.recoupsJson.
 *
 * For every recoup row, answers:
 *   1. Is there recoup-related language in the deal source (dealNotesFreetext)?
 *   2. Did the parser emit a RecoupRule or recoup ambiguity flag?
 *   3. Did the recoup only appear in settlement actuals (actuals-only)?
 *   4. Is this a post-settlement push-back?
 *
 * Classification per recoup row:
 *   A  deal-source recoup term missed by parser
 *         (deal notes contain recoup language, but no parsed recoup rule/flag for that category)
 *   B  actuals-only recoup
 *         (no recoup language in deal notes; recoup entered only at settlement time)
 *   C  recoup with insufficient source evidence
 *         (vague or contradictory notes; cannot determine whether A or B applies)
 *   D  post-settlement concession / status-cleanup
 *         (label or settlement notes indicate the recoup was added/disputed after settlement sent)
 *   E  parser-covered / unsupported formula / other
 *         (parser correctly emitted a rule or flag; or formula prevents calculation)
 *
 * Outputs:
 *   A. Summary — shows-with-recoups totals
 *   B. Classification breakdown — disputed rows only
 *   C. Category breakdown — all recoup rows and disputed rows by recoup category
 *   D. Source-coverage finding — per-category parser-miss rate
 *   E. Per-show detail — one block per recoup row
 *
 * Do not change product behavior.
 *
 * Run:
 *   npx tsx scripts/audit-recoup-source-coverage.ts
 */

import { db, client } from "@/db/index";
import {
  shows,
  deals,
  settlements,
  parsedDealTermsTable,
  artists,
} from "@/db/schema";
import type { Deal, Settlement, Recoup } from "@/db/schema";
import type { ParsedDealTerms, RecoupCategory } from "@/lib/settlement/types";
import { lte, inArray } from "drizzle-orm";

// ─── Recoup-language keyword patterns ────────────────────────────────────────
//
// Applied to dealNotesFreetext to determine if the deal source mentions recoups.
// Deliberately broad — any match counts as "deal source mentions recoups."

const RECOUP_PATTERNS: RegExp[] = [
  /recoup/i,
  /off\s+the\s+top/i,
  /against\s+gross/i,
  /against\s+net/i,
  /reimburs/i,
  /prior\s+advance/i,
  /tour\s+(advance|support)/i,
  /marketing\s+(spend|cost|charge|fee|recoup|deduct)/i,
  /co-?op\s+(marketing|spend)/i,
  /ad\s+(spend|budget|recoup)/i,
  /hospitality\s+(is\s+)?(recouped|deducted|off|overage)/i,
  /production\s+(is\s+)?(recouped|deducted|overage)/i,
  /backline\s+(recoup|deduct|cost|charge)/i,
  /drum\s+riser\s+(recoup|is)/i,
  /damages\s+(recouped|deducted)/i,
];

/** Extract up to `maxExcerpts` text excerpts around matching terms. */
function findRecoupExcerpts(text: string, maxExcerpts = 3): string[] {
  const excerpts: string[] = [];
  const seen = new Set<string>();
  for (const re of RECOUP_PATTERNS) {
    const idx = text.search(re);
    if (idx === -1) continue;
    const start = Math.max(0, idx - 35);
    const end   = Math.min(text.length, idx + 80);
    const excerpt = `"${text.slice(start, end).replace(/\s+/g, " ").trim()}"`;
    if (!seen.has(excerpt)) {
      seen.add(excerpt);
      excerpts.push(excerpt);
    }
    if (excerpts.length >= maxExcerpts) break;
  }
  return excerpts;
}

const mentionsRecoup = (text: string) => RECOUP_PATTERNS.some((re) => re.test(text));

// ─── Post-settlement heuristics ───────────────────────────────────────────────

const POST_SETTLEMENT_LABEL_RE = /post-?show\s+pushback|pushback|late-?add|added\s+after|came\s+back/i;
const POST_SETTLEMENT_NOTES_RE = /TM\s+emailed|never\s+resolved|carrying\s+as\s+outstanding|came\s+back\s+later|after\s+the\s+show|emailed\s+.*after|never\s+re-issued/i;

// ─── Classification ───────────────────────────────────────────────────────────

type Classification = "A_parser_miss" | "B_actuals_only" | "C_insufficient_evidence" | "D_post_settlement" | "E_covered_or_other";

const CLASSIFICATION_LABELS: Record<Classification, string> = {
  A_parser_miss:           "A  parser miss — recoup language in deal notes, not parsed",
  B_actuals_only:          "B  actuals-only — no recoup language in deal source",
  C_insufficient_evidence: "C  insufficient evidence — cannot determine A vs B",
  D_post_settlement:       "D  post-settlement concession / status cleanup",
  E_covered_or_other:      "E  parser-covered or unsupported-formula / other",
};

function classify(
  dealNotesHasRecoup: boolean,
  parsedHasRuleForCategory: boolean,
  parsedHasRecoupFlag: boolean,
  recoupLabel: string,
  settlementNotes: string,
  dealNotes: string,
): { cls: Classification; note: string } {
  // E: parser correctly handled it
  if (parsedHasRuleForCategory || parsedHasRecoupFlag) {
    return { cls: "E_covered_or_other", note: "Parser emitted recoup rule or flag for this category" };
  }

  // D: post-settlement push-back — label or notes are explicit
  if (POST_SETTLEMENT_LABEL_RE.test(recoupLabel) || POST_SETTLEMENT_NOTES_RE.test(settlementNotes)) {
    const evidence = POST_SETTLEMENT_LABEL_RE.test(recoupLabel)
      ? `label: "${recoupLabel.slice(0, 80)}"`
      : `settlement notes: "${settlementNotes.slice(0, 100)}"`;
    return { cls: "D_post_settlement", note: `Post-settlement event — ${evidence}` };
  }

  // A: deal notes mention recoup terms but parser did not emit a rule for this category
  if (dealNotesHasRecoup) {
    return { cls: "A_parser_miss", note: "Deal notes contain recoup-related language; parser emitted no rule/flag for this category" };
  }

  // C: deal notes are very short/absent AND settlement notes are also thin → truly unknown
  const noteLength = (dealNotes + settlementNotes).replace(/\s/g, "").length;
  if (noteLength < 30) {
    return { cls: "C_insufficient_evidence", note: "Deal notes and settlement notes are too sparse to classify" };
  }

  // B: no recoup language in deal notes, no post-settlement evidence → actuals-only
  return { cls: "B_actuals_only", note: "No recoup language in deal notes; recoup was entered only in settlement actuals" };
}

// ─── Data types ───────────────────────────────────────────────────────────────

type RecoupAuditRow = {
  showId: string;
  artistName: string;
  showDate: string;
  dealType: string;
  settlementStatus: string;

  recoupCategory: RecoupCategory;
  recoupLabel: string;
  recoupAmount: number | null;
  recoupStatus: string;

  dealNotesExcerpts: string[];     // recoup-related excerpts from dealNotesFreetext
  dealNotesHasRecoup: boolean;
  dealNotesFull: string;

  parsedRecoupRules: string;       // summary of parsedTerms.recoupRules
  parsedRecoupFlags: string;       // recoup_treatment_unclear / recoup_amount_unclear
  parsedHasRuleForCategory: boolean;
  parsedHasAnyRecoupFlag: boolean;

  settlementNotes: string;
  internalNotes: string;

  classification: Classification;
  classificationNote: string;
};

// ─── Chunked IN query helper ──────────────────────────────────────────────────

async function chunkIn<T>(
  ids: string[],
  size: number,
  fn: (chunk: string[]) => Promise<T[]>,
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += size) {
    out.push(...(await fn(ids.slice(i, i + size))));
  }
  return out;
}

// ─── Formatting ───────────────────────────────────────────────────────────────

function pct(n: number, d: number): string {
  if (d === 0) return "—";
  return `${((n / d) * 100).toFixed(1)}%`;
}

function usd(n: number | null | undefined): string {
  if (n == null) return "n/a";
  return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function pad(s: string | number, w: number, right = false): string {
  const str = String(s);
  return right ? str.padEnd(w) : str.padStart(w);
}

function tr(cells: (string | number)[], widths: number[], ra: boolean[]): string {
  return cells.map((c, i) => ra[i] ? pad(c, widths[i]) : pad(c, widths[i], true)).join("  ");
}

function hr(widths: number[]): string {
  return widths.map((w) => "─".repeat(w)).join("  ");
}

function wrap(text: string, max = 90): string[] {
  const lines: string[] = [];
  let s = text.replace(/\s+/g, " ").trim();
  while (s.length > max) {
    const cut = s.lastIndexOf(" ", max);
    const at  = cut > 0 ? cut : max;
    lines.push(s.slice(0, at));
    s = s.slice(at + 1);
  }
  if (s) lines.push(s);
  return lines;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const today = new Date().toISOString().slice(0, 10);
  console.log(`\naudit-recoup-source-coverage  (past shows ≤ ${today})\n`);

  // 1. All past shows
  const pastShows = await db
    .select({ show: shows })
    .from(shows)
    .where(lte(shows.date, today));

  const allShowIds = pastShows.map((r) => r.show.id);
  const showById   = new Map(pastShows.map((r) => [r.show.id, r.show]));
  const CHUNK = 200;

  console.log(`  Loading ${allShowIds.length} past shows…`);

  // 2. Batch-load
  const [allDeals, allSettlements, allParsed, allArtists] = await Promise.all([
    chunkIn(allShowIds, CHUNK, (ids) =>
      db.select({ showId: deals.showId, dealType: deals.dealType, dealNotesFreetext: deals.dealNotesFreetext })
        .from(deals).where(inArray(deals.showId, ids))),
    chunkIn(allShowIds, CHUNK, (ids) =>
      db.select({ showId: settlements.showId, status: settlements.status, recoupsJson: settlements.recoupsJson, notes: settlements.notes })
        .from(settlements).where(inArray(settlements.showId, ids))),
    chunkIn(allShowIds, CHUNK, (ids) =>
      db.select({ showId: parsedDealTermsTable.showId, termsJson: parsedDealTermsTable.termsJson })
        .from(parsedDealTermsTable).where(inArray(parsedDealTermsTable.showId, ids))),
    db.select({ id: artists.id, name: artists.name }).from(artists),
  ]);

  const dealByShow     = new Map(allDeals.map((d) => [d.showId, d]));
  const settlByShow    = new Map(allSettlements.map((s) => [s.showId, s]));
  const parsedByShow   = new Map(allParsed.map((p) => [p.showId, p.termsJson]));
  const artistById     = new Map(allArtists.map((a) => [a.id, a.name]));

  // 3. Build audit rows — one per recoup entry
  console.log("  Classifying recoup rows…\n");

  const auditRows: RecoupAuditRow[] = [];

  // Counters for summary
  let showsWithAnyRecoup = 0;
  let showsWithDisputedRecoup = 0;
  let totalRecoupRows = 0;
  let totalDisputedRows = 0;

  for (const { show } of pastShows) {
    const sett = settlByShow.get(show.id);
    if (!sett || !sett.recoupsJson) continue;

    let recoups: Recoup[] = [];
    try { recoups = JSON.parse(sett.recoupsJson); } catch { continue; }
    if (!recoups.length) continue;

    showsWithAnyRecoup++;
    totalRecoupRows += recoups.length;
    const hasDisputed = recoups.some((r) => r.status === "disputed");
    if (hasDisputed) showsWithDisputedRecoup++;

    const deal      = dealByShow.get(show.id);
    const dealNotes = deal?.dealNotesFreetext ?? "";
    const dealType  = deal?.dealType ?? "unknown";
    const settlNotes = sett.notes ?? "";
    const internalNotes = show.internalNotes ?? "";
    const artistName = artistById.get(show.artistId) ?? "(unknown)";

    // Parse deal terms
    let terms: ParsedDealTerms | null = null;
    const termsJson = parsedByShow.get(show.id);
    try { terms = termsJson ? JSON.parse(termsJson) as ParsedDealTerms : null; } catch { /* */ }

    const parsedRecoupRules = terms?.recoupRules ?? [];
    const parsedRecoupFlags = (terms?.ambiguityFlags ?? [])
      .filter((f) => f.type === "recoup_treatment_unclear" || f.type === "recoup_amount_unclear");

    const parsedRulesSummary = parsedRecoupRules.length > 0
      ? parsedRecoupRules.map((r) => `${r.category}:${r.treatment}`).join(", ")
      : "none";
    const parsedFlagsSummary = parsedRecoupFlags.length > 0
      ? parsedRecoupFlags.map((f) => f.type).join(", ")
      : "none";

    const dealNotesHasRecoup = mentionsRecoup(dealNotes);
    const dealNotesExcerpts  = findRecoupExcerpts(dealNotes);

    for (const recoup of recoups) {
      if (recoup.status === "disputed") totalDisputedRows++;

      const parsedHasRuleForCategory = parsedRecoupRules.some(
        (r) => r.category === recoup.category,
      );
      const parsedHasAnyRecoupFlag = parsedRecoupFlags.length > 0;

      const { cls, note } = classify(
        dealNotesHasRecoup,
        parsedHasRuleForCategory,
        parsedHasAnyRecoupFlag,
        recoup.label,
        settlNotes,
        dealNotes,
      );

      auditRows.push({
        showId:           show.id,
        artistName,
        showDate:         show.date,
        dealType,
        settlementStatus: sett.status,

        recoupCategory: recoup.category as RecoupCategory,
        recoupLabel:    recoup.label,
        recoupAmount:   recoup.amount ?? null,
        recoupStatus:   recoup.status,

        dealNotesExcerpts,
        dealNotesHasRecoup,
        dealNotesFull: dealNotes,

        parsedRecoupRules: parsedRulesSummary,
        parsedRecoupFlags: parsedFlagsSummary,
        parsedHasRuleForCategory,
        parsedHasAnyRecoupFlag,

        settlementNotes: settlNotes,
        internalNotes,

        classification:     cls,
        classificationNote: note,
      });
    }
  }

  const allDisputed   = auditRows.filter((r) => r.recoupStatus === "disputed");
  const allAgreed     = auditRows.filter((r) => r.recoupStatus === "agreed");
  const allWithdrawn  = auditRows.filter((r) => r.recoupStatus === "withdrawn");

  // ════════════════════════════════════════════════════════════════════════════
  // A. SUMMARY
  // ════════════════════════════════════════════════════════════════════════════

  console.log("═".repeat(68));
  console.log("A. SUMMARY — ALL RECOUP ROWS");
  console.log("═".repeat(68));

  const aCols = [46, 8, 12];
  console.log("\n" + tr(["Metric", "Count", "% of past"], aCols, [false, true, true]));
  console.log(hr(aCols));

  const aRows: [string, number | string, string][] = [
    ["totalPastShows",                allShowIds.length,       "100%"],
    ["showsWithAnyRecoupRow",         showsWithAnyRecoup,      pct(showsWithAnyRecoup, allShowIds.length)],
    ["showsWithDisputedRecoup",       showsWithDisputedRecoup, pct(showsWithDisputedRecoup, allShowIds.length)],
    ["---",                           "---", "---"],
    ["totalRecoupRows (all statuses)", totalRecoupRows, ""],
    ["  agreed recoup rows",          allAgreed.length, pct(allAgreed.length, totalRecoupRows)],
    ["  disputed recoup rows",        totalDisputedRows, pct(totalDisputedRows, totalRecoupRows)],
    ["  withdrawn recoup rows",       allWithdrawn.length, pct(allWithdrawn.length, totalRecoupRows)],
    ["---",                           "---", "---"],
    ["disputed rows with deal-note recoup language", allDisputed.filter(r => r.dealNotesHasRecoup).length,
      pct(allDisputed.filter(r => r.dealNotesHasRecoup).length, totalDisputedRows)],
    ["disputed rows — no deal-note language (actuals-only)", allDisputed.filter(r => !r.dealNotesHasRecoup).length,
      pct(allDisputed.filter(r => !r.dealNotesHasRecoup).length, totalDisputedRows)],
    ["disputed rows — parser emitted recoup rule/flag",  allDisputed.filter(r => r.parsedHasRuleForCategory || r.parsedHasAnyRecoupFlag).length,
      pct(allDisputed.filter(r => r.parsedHasRuleForCategory || r.parsedHasAnyRecoupFlag).length, totalDisputedRows)],
  ];

  for (const [label, count, p] of aRows) {
    if (label === "---") { console.log(hr(aCols)); continue; }
    console.log(tr([label, count, p], aCols, [false, true, true]));
  }

  // ════════════════════════════════════════════════════════════════════════════
  // B. CLASSIFICATION BREAKDOWN — DISPUTED ROWS ONLY
  // ════════════════════════════════════════════════════════════════════════════

  console.log("\n" + "═".repeat(78));
  console.log("B. CLASSIFICATION BREAKDOWN  (disputed recoup rows only)");
  console.log("═".repeat(78));

  const clsOrder: Classification[] = [
    "A_parser_miss", "B_actuals_only", "C_insufficient_evidence", "D_post_settlement", "E_covered_or_other",
  ];

  const bCols = [55, 7, 10];
  console.log("\n" + tr(["Classification", "Count", "% of disp"], bCols, [false, true, true]));
  console.log(hr(bCols));

  for (const cls of clsOrder) {
    const rows = allDisputed.filter((r) => r.classification === cls);
    console.log(tr([CLASSIFICATION_LABELS[cls], rows.length, pct(rows.length, totalDisputedRows)], bCols, [false, true, true]));
  }

  // ════════════════════════════════════════════════════════════════════════════
  // C. CATEGORY BREAKDOWN
  // ════════════════════════════════════════════════════════════════════════════

  console.log("\n" + "═".repeat(78));
  console.log("C. CATEGORY BREAKDOWN  (all rows → disputed rows → parser coverage)");
  console.log("═".repeat(78));

  const categories: RecoupCategory[] = [
    "marketing", "production_overage", "hospitality_overage",
    "prior_advance", "damages", "other",
  ];

  const cCols = [22, 6, 8, 10, 14, 14];
  console.log("\n" + tr(
    ["category", "total", "agreed", "disputed", "dealNoteHit", "parsedCovered"],
    cCols, [false, true, true, true, true, true],
  ));
  console.log(hr(cCols));

  for (const cat of categories) {
    const catRows   = auditRows.filter((r) => r.recoupCategory === cat);
    if (catRows.length === 0) continue;
    const catDisp   = catRows.filter((r) => r.recoupStatus === "disputed");
    const catAgreed = catRows.filter((r) => r.recoupStatus === "agreed");
    const catHit    = catDisp.filter((r) => r.dealNotesHasRecoup);
    const catParsed = catDisp.filter((r) => r.parsedHasRuleForCategory || r.parsedHasAnyRecoupFlag);
    console.log(tr(
      [cat, catRows.length, catAgreed.length,
        `${catDisp.length} (${pct(catDisp.length, catRows.length)})`,
        `${catHit.length}/${catDisp.length}`,
        `${catParsed.length}/${catDisp.length}`],
      cCols, [false, true, true, false, false, false],
    ));
  }

  // ════════════════════════════════════════════════════════════════════════════
  // D. SOURCE-COVERAGE FINDING
  // ════════════════════════════════════════════════════════════════════════════

  console.log("\n" + "═".repeat(78));
  console.log("D. SOURCE-COVERAGE FINDING");
  console.log("═".repeat(78));

  const parserMisses    = allDisputed.filter((r) => r.classification === "A_parser_miss");
  const actualsOnly     = allDisputed.filter((r) => r.classification === "B_actuals_only");
  const insufficient    = allDisputed.filter((r) => r.classification === "C_insufficient_evidence");
  const postSettlement  = allDisputed.filter((r) => r.classification === "D_post_settlement");
  const covered         = allDisputed.filter((r) => r.classification === "E_covered_or_other");

  console.log(`
  Of ${totalDisputedRows} disputed recoup rows across ${showsWithDisputedRecoup} shows:

  ${parserMisses.length} rows (${pct(parserMisses.length, totalDisputedRows)}) — CLASS A: PARSER MISS
    Deal source DOES mention recoup-related language, but the parser emitted no
    recoup rule or flag for that category. Changing the parser could help.
    ${parserMisses.length === 0 ? "→ None found. The parser is not silently dropping explicit recoup terms." : ""}

  ${actualsOnly.length} rows (${pct(actualsOnly.length, totalDisputedRows)}) — CLASS B: ACTUALS-ONLY
    Deal source does NOT mention recoup-related language. The recoup was entered
    unilaterally at settlement time by the venue — it was not in the deal contract.
    → Neither a parser fix nor Module 3 assumptions can prevent these.
    → Requires: (1) recoup pre-approval workflow, or (2) structured capture of
      recoup terms at deal-intake time (before the show).

  ${postSettlement.length} rows (${pct(postSettlement.length, totalDisputedRows)}) — CLASS D: POST-SETTLEMENT
    The recoup row was added or disputed after the settlement was already submitted.
    Label or notes explicitly indicate a post-show push-back.
    → Requires: dispute workflow / timeline enforcement (status-machine fix).

  ${insufficient.length} rows (${pct(insufficient.length, totalDisputedRows)}) — CLASS C: INSUFFICIENT EVIDENCE
    Notes are too sparse to determine whether the recoup had a deal-source basis.
    → Requires: better source-note capture at deal intake and settlement sign-off.

  ${covered.length} rows (${pct(covered.length, totalDisputedRows)}) — CLASS E: PARSER-COVERED / OTHER
    Parser correctly emitted a recoup rule or flag. Dispute is about treatment,
    not about whether the recoup was in scope.
    → Module 3 assumption (recoup_treatment) can help here.
`);

  // ════════════════════════════════════════════════════════════════════════════
  // E. PER-SHOW DETAIL
  // ════════════════════════════════════════════════════════════════════════════

  console.log("═".repeat(100));
  console.log("E. PER-SHOW DETAIL  (one block per recoup row; sorted by showId)");
  console.log("═".repeat(100));

  // Group by showId for readability
  const showGroups = new Map<string, RecoupAuditRow[]>();
  for (const row of auditRows) {
    const arr = showGroups.get(row.showId) ?? [];
    arr.push(row);
    showGroups.set(row.showId, arr);
  }

  const sortedShows = [...showGroups.entries()].sort(([a], [b]) => a.localeCompare(b));

  for (const [showId, rows] of sortedShows) {
    const first = rows[0];
    const hasDisputed = rows.some((r) => r.recoupStatus === "disputed");

    console.log(`\n${"─".repeat(100)}`);
    console.log(`  ${first.showDate}  ${showId}  ${first.artistName.padEnd(24)}  ${first.dealType}  [${first.settlementStatus.toUpperCase()}]`);

    // Deal notes (first 220 chars)
    const dnPreview = first.dealNotesFull.slice(0, 220).replace(/\s+/g, " ").trim();
    if (dnPreview) {
      console.log(`\n  dealNotesFreetext: "${dnPreview}${first.dealNotesFull.length > 220 ? "…" : ""}"`);
    } else {
      console.log(`\n  dealNotesFreetext: (empty)`);
    }

    if (first.dealNotesHasRecoup) {
      console.log(`  ✓ deal notes mention recoup-related language`);
      for (const ex of first.dealNotesExcerpts) {
        console.log(`    → ${ex}`);
      }
    } else {
      console.log(`  ✗ deal notes: no recoup-related language detected`);
    }

    // Parsed terms
    console.log(`\n  parsedTerms.recoupRules : ${first.parsedRecoupRules}`);
    console.log(`  parsedTerms.recoupFlags : ${first.parsedRecoupFlags}`);

    // Settlement/internal notes
    if (first.settlementNotes) {
      const preview = first.settlementNotes.slice(0, 180).replace(/\s+/g, " ").trim();
      console.log(`\n  settlementNotes : "${preview}${first.settlementNotes.length > 180 ? "…" : ""}"`);
    }
    if (first.internalNotes) {
      const preview = first.internalNotes.slice(0, 180).replace(/\s+/g, " ").trim();
      console.log(`  internalNotes   : "${preview}${first.internalNotes.length > 180 ? "…" : ""}"`);
    }

    // Recoup rows
    console.log(`\n  Recoup rows (${rows.length}):`);
    for (const r of rows) {
      const marker = r.recoupStatus === "disputed" ? "⚠ DISPUTED" : r.recoupStatus === "withdrawn" ? "withdrawn " : "agreed    ";
      const cls    = r.classification.split("_")[0]; // "A", "B", "C", "D", "E"
      console.log(`    [${marker}]  cat=${r.recoupCategory.padEnd(20)}  ${usd(r.recoupAmount).padStart(10)}  label="${r.recoupLabel.slice(0, 50)}"`);
      if (r.recoupStatus === "disputed") {
        console.log(`               class=${cls}  ${r.classificationNote}`);
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // TRAILER
  // ════════════════════════════════════════════════════════════════════════════

  console.log(`\n${"─".repeat(100)}`);
  console.log(`\naudit-recoup-source-coverage: done.`);
  console.log(`  ${showsWithAnyRecoup} shows with recoups  •  ${totalRecoupRows} total rows  •  ${totalDisputedRows} disputed rows`);
  console.log(`  Classification of disputed rows: A=${parserMisses.length}  B=${actualsOnly.length}  C=${insufficient.length}  D=${postSettlement.length}  E=${covered.length}\n`);

  await client.close();
}

main().catch((err) => {
  console.error("\naudit-recoup-source-coverage: fatal error\n", err);
  process.exit(1);
});
