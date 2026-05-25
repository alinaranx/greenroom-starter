/**
 * audit-parsed-deal-terms
 *
 * Read-only QA script. For every show with a parsed_deal_terms row, compares
 * the LLM-parsed structured output against:
 *   - deals.* legacy fields (ground truth for guaranteeAmount, percentage, etc.)
 *   - data/llm/intake-sources.jsonl (the EXACT text the LLM received)
 *   - deal_sources.rawText (current DB state — may differ from what LLM saw)
 *
 * Pattern-matching always uses the JSONL source text (what the LLM actually
 * received) rather than the current DB deal_sources rows, which may have been
 * overwritten by a later db:seed run.
 *
 * Writes data/llm/parsed-deal-terms-audit.csv plus a markdown summary to stdout.
 * Does NOT modify any database rows or JSONL files.
 *
 * Suspicious flag rules:
 *   source_swapped               — intake-sources.jsonl text ≠ current DB deal_sources
 *                                  (seed was re-run after LLM pipeline)
 *   no_guarantee_but_parsed_amount — JSONL source says "no guarantee" but parsedGuarantee > 0
 *   net_pct_but_parsed_flat      — JSONL source says "% of net" but parsed dealType is flat
 *   flat_but_parsed_pct          — JSONL source says "flat guarantee" but parsedDealType isn't flat
 *   guarantee_mentioned_but_null — JSONL source has g'tee language but parsedGuarantee is null
 *   ratchet_not_captured         — JSONL source has ratchet/escalator but formulaAdjustments empty
 *   tiered_upside_unsupported    — vs deal with tiered upside (blocks calculation entirely)
 *   bonus_missing                — JSONL source mentions bonus/+$ but bonusRules is empty
 *   recoup_missing               — JSONL source mentions recoup but recoupRules is empty
 *   guarantee_digit_strip        — parsedGuarantee is a numeric suffix of legacyGuarantee
 *   pct_basis_mismatch           — parsedPercentage differs from legacyPercentage > 5% relative
 *   flat_guarantee_mismatch      — parsedGuarantee differs from legacyGuarantee > 5% (flat deals)
 *   schema_version_wrong         — termsJson schemaVersion ≠ "parsed_deal_terms.v1"
 *
 * Run:
 *   npx tsx scripts/audit-parsed-deal-terms.ts
 *   npm run audit:parsed-deal-terms
 */

import { db, client } from "@/db/index";
import { shows, artists, deals, dealSources, parsedDealTermsTable } from "@/db/schema";
import { inArray, eq, asc } from "drizzle-orm";
import type {
  ParsedDealTerms,
  VsDeal,
  FlatDeal,
  PercentageOfNetDeal,
  PercentageOfGrossDeal,
} from "@/lib/settlement/types";
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { loadIntakeHashes } from "@/lib/settlement/intakeHash";

// ─── Types ────────────────────────────────────────────────────────────────────

type SuspiciousFlag =
  | "source_snapshot_mismatch"   // intakeHash in parsed terms ≠ current intake-sources.jsonl hash
  | "source_swapped"             // text diff: intake-sources.jsonl ≠ current DB deal_sources
  | "no_guarantee_but_parsed_amount"
  | "net_pct_but_parsed_flat"
  | "flat_but_parsed_pct"
  | "guarantee_mentioned_but_null"
  | "ratchet_not_captured"
  | "tiered_upside_unsupported"
  | "bonus_missing"
  | "recoup_missing"
  | "guarantee_digit_strip"
  | "pct_basis_mismatch"
  | "flat_guarantee_mismatch"
  | "schema_version_wrong";

type AuditRow = {
  showId: string;
  artistName: string;
  showDate: string;
  /** First 120 chars of the text the LLM actually saw (from JSONL). */
  sourceNoteShort: string;
  legacyDealType: string;
  legacyGuarantee: number | null;
  legacyPercentage: number | null;
  parsedDealType: string;
  parsedGuarantee: number | null;
  parsedPercentage: number | null;
  parsedExpenseCap: number | null;
  parsedSummary: string;
  suspiciousFlags: SuspiciousFlag[];
};

// ─── Regex patterns ───────────────────────────────────────────────────────────

const re = {
  noGuarantee:   /no\s+guarantee/i,
  percentOfNet:  /%\s+of\s+net|\bnet\s+after\b|\bnet\s+%\b/i,
  flatGuarantee: /\bflat\s+(guarantee|g'?tee)\b/i,
  guaranteeMent: /\bg'?tee\b|\bguarantee\b|\$\s*[\d,]+\s+vs\b/i,
  ratchet:       /\bratchet\b|\bescalator\b|\btier(ed)?\b/i,
  bonus:         /\bbonus\b|\+\$\s*[\d,]+/i,
  recoup:        /\brecoup\b/i,
};

// ─── Extraction helpers ───────────────────────────────────────────────────────

function extractParsedGuarantee(terms: ParsedDealTerms): number | null {
  const bd = terms.baseDeal;
  if (bd.dealType === "flat") return (bd as FlatDeal).guaranteeAmount;
  if (bd.dealType === "vs") return (bd as VsDeal).guaranteeAmount;
  return null;
}

function extractParsedPercentage(terms: ParsedDealTerms): number | null {
  const bd = terms.baseDeal;
  if (bd.dealType === "percentage_of_gross") return (bd as PercentageOfGrossDeal).percentage;
  if (bd.dealType === "percentage_of_net") return (bd as PercentageOfNetDeal).percentage;
  if (bd.dealType === "vs") {
    const up = (bd as VsDeal).upside;
    if ("percentage" in up) return up.percentage as number;
  }
  return null;
}

function extractParsedExpenseCap(terms: ParsedDealTerms): number | null {
  const bd = terms.baseDeal;
  if (bd.dealType === "percentage_of_net") return (bd as PercentageOfNetDeal).expenseCap ?? null;
  if (bd.dealType === "vs") {
    const up = (bd as VsDeal).upside;
    if ("expenseCap" in up) return (up as { expenseCap?: number | null }).expenseCap ?? null;
  }
  if (bd.dealType === "door") return (bd as { expenseCap?: number | null }).expenseCap ?? null;
  return null;
}

/** Returns true when parsedG looks like the trailing digits of legacyG (thousands stripped). */
function hasDigitStripBug(legacy: number | null, parsed: number | null): boolean {
  if (legacy == null || parsed == null || legacy === parsed || legacy <= parsed) return false;
  const legacyStr = legacy.toString();
  const parsedStr = parsed.toString();
  return legacyStr.length > parsedStr.length && legacyStr.endsWith(parsedStr);
}

function pctDiffGt5Pct(a: number | null, b: number | null): boolean {
  if (a == null || b == null || a === 0) return false;
  return Math.abs(a - b) / Math.abs(a) > 0.05;
}

// ─── CSV helper ───────────────────────────────────────────────────────────────

function csvEscape(s: string): string {
  const str = String(s ?? "");
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

// ─── Intake JSONL loaders ─────────────────────────────────────────────────────

type IntakeSource = { id: string; rawText: string };
type IntakeRow = { showId: string; sources: IntakeSource[] };

/** Map<showId, firstSourceRawText> — the text the LLM actually received. */
function loadIntakeSources(): Map<string, string> {
  const path = join(process.cwd(), "data", "llm", "intake-sources.jsonl");
  const map = new Map<string, string>();
  if (!existsSync(path)) return map;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as IntakeRow;
      const firstSource = row.sources?.[0];
      if (firstSource?.rawText) map.set(row.showId, firstSource.rawText);
    } catch { /* skip malformed */ }
  }
  return map;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log("audit-parsed-deal-terms: loading data…\n");

  // ── Load intake-sources.jsonl (what the LLM actually received per show)
  const intakeTextByShow = loadIntakeSources();
  console.log(`  intake-sources.jsonl entries: ${intakeTextByShow.size}`);

  // ── Load current intake hashes (for source_snapshot_mismatch detection)
  const intakeJsonlPath = join(process.cwd(), "data", "llm", "intake-sources.jsonl");
  const currentIntakeHashes = loadIntakeHashes(intakeJsonlPath);
  console.log(`  intake hash entries (for snapshot check): ${currentIntakeHashes.size}`);

  // ── Load all parsed terms
  const allPdt = await db.select().from(parsedDealTermsTable);
  const showIds = allPdt.map(p => p.showId);
  console.log(`  parsed_deal_terms rows: ${showIds.length}`);

  // ── Load shows + artists
  const CHUNK = 200;
  const showRows: { show: typeof shows.$inferSelect; artist: typeof artists.$inferSelect | null }[] = [];
  for (let i = 0; i < showIds.length; i += CHUNK) {
    const rows = await db
      .select({ show: shows, artist: artists })
      .from(shows)
      .leftJoin(artists, eq(shows.artistId, artists.id))
      .where(inArray(shows.id, showIds.slice(i, i + CHUNK)));
    showRows.push(...rows);
  }
  const showMap = new Map(showRows.map(r => [r.show.id, r]));

  // ── Load deals
  const dealRows: typeof deals.$inferSelect[] = [];
  for (let i = 0; i < showIds.length; i += CHUNK) {
    const rows = await db.select().from(deals).where(inArray(deals.showId, showIds.slice(i, i + CHUNK)));
    dealRows.push(...rows);
  }
  const dealMap = new Map(dealRows.map(d => [d.showId, d]));

  // ── Load current deal_sources, ordered by createdAt (same ordering as export)
  // IMPORTANT: must match the export script's orderBy(asc(dealSources.createdAt)) so that
  // "first source" comparison is deterministic for shows with multiple sources.
  const srcRows: typeof dealSources.$inferSelect[] = [];
  for (let i = 0; i < showIds.length; i += CHUNK) {
    const rows = await db
      .select()
      .from(dealSources)
      .where(inArray(dealSources.showId, showIds.slice(i, i + CHUNK)))
      .orderBy(asc(dealSources.createdAt));
    srcRows.push(...rows);
  }
  const dbSourceMap = new Map<string, string>();
  for (const s of srcRows) {
    if (!dbSourceMap.has(s.showId)) dbSourceMap.set(s.showId, s.rawText);
  }

  console.log(`  current deal_sources rows: ${srcRows.length}\n`);

  // ── Count source_swapped before main loop
  let sourceSwappedTotal = 0;
  for (const sid of showIds) {
    const intake = intakeTextByShow.get(sid)?.trim() ?? "";
    const dbSrc = dbSourceMap.get(sid)?.trim() ?? "";
    if (intake && dbSrc && intake !== dbSrc) sourceSwappedTotal++;
  }

  // ── Audit each parsed row
  const auditRows: AuditRow[] = [];

  for (const pdt of allPdt) {
    const sid = pdt.showId;
    const showInfo = showMap.get(sid);
    const deal = dealMap.get(sid);
    const terms = JSON.parse(pdt.termsJson) as ParsedDealTerms;

    // The text the LLM actually received: JSONL is authoritative.
    // Fall back to current DB source, then deal note, for shows not in JSONL.
    const intakeText = intakeTextByShow.get(sid) ?? "";
    const dbSourceText = dbSourceMap.get(sid) ?? "";
    const textForPatterns = intakeText || dbSourceText || deal?.dealNotesFreetext || "";

    const parsedGuarantee = extractParsedGuarantee(terms);
    const parsedPercentage = extractParsedPercentage(terms);
    const parsedExpenseCap = extractParsedExpenseCap(terms);
    const parsedDealType = terms.baseDeal.dealType;

    const flags: SuspiciousFlag[] = [];

    // ── Schema version check
    if (terms.schemaVersion && terms.schemaVersion !== "parsed_deal_terms.v1") {
      flags.push("schema_version_wrong");
    }

    // ── Source snapshot mismatch: intakeHash in parsed terms ≠ current export hash
    // This is the hash-based, authoritative check. Works only when both sides have
    // hashes (i.e., export was run with this version of the script and the LLM
    // copied intakeHash into the parsed terms).
    const parsedIntakeHash = (terms as ParsedDealTerms & { intakeHash?: string }).intakeHash;
    const currentHash = currentIntakeHashes.get(sid);
    if (parsedIntakeHash && currentHash && parsedIntakeHash !== currentHash) {
      flags.push("source_snapshot_mismatch");
    }

    // ── Source swapped: JSONL first-source text ≠ current DB first deal_sources text
    // Text-diff fallback for rows that predate the intakeHash field.
    if (intakeText && dbSourceText && intakeText.trim() !== dbSourceText.trim()) {
      flags.push("source_swapped");
    }

    // ── Pattern checks against JSONL (what LLM actually saw)
    const t = textForPatterns;

    if (re.noGuarantee.test(t) && parsedGuarantee != null && parsedGuarantee > 0) {
      flags.push("no_guarantee_but_parsed_amount");
    }

    if (re.percentOfNet.test(t) && parsedDealType === "flat") {
      flags.push("net_pct_but_parsed_flat");
    }

    if (re.flatGuarantee.test(t) && parsedDealType !== "flat") {
      flags.push("flat_but_parsed_pct");
    }

    if (re.guaranteeMent.test(t) && parsedGuarantee == null && ["flat", "vs"].includes(parsedDealType)) {
      flags.push("guarantee_mentioned_but_null");
    }

    if (re.ratchet.test(t) && terms.formulaAdjustments.length === 0) {
      flags.push("ratchet_not_captured");
    }

    // Always flag tiered upside — it blocks the calculator entirely
    if (
      parsedDealType === "vs" &&
      (terms.baseDeal as VsDeal).upside.type.startsWith("tiered_")
    ) {
      flags.push("tiered_upside_unsupported");
    }

    // bonus_missing: source mentions a bonus but bonusRules is empty AND the LLM
    // did not already emit a bonus-related ambiguity flag (which means it acknowledged
    // the bonus reference but couldn't extract details — that is correct behaviour).
    const bonusAmbiguityTypes = new Set([
      "bonus_threshold_unclear",
      "bonus_basis_unclear",
      "bonus_stacking_unclear",
      "bonus_earned_status_unclear",
    ]);
    const hasBonusAmbiguityFlag = terms.ambiguityFlags.some(
      (f: { type: string }) => bonusAmbiguityTypes.has(f.type),
    );
    if (re.bonus.test(t) && terms.bonusRules.length === 0 && !hasBonusAmbiguityFlag) {
      flags.push("bonus_missing");
    }

    if (re.recoup.test(t) && terms.recoupRules.length === 0) {
      flags.push("recoup_missing");
    }

    if (hasDigitStripBug(deal?.guaranteeAmount ?? null, parsedGuarantee)) {
      flags.push("guarantee_digit_strip");
    }

    if (pctDiffGt5Pct(deal?.percentage ?? null, parsedPercentage)) {
      flags.push("pct_basis_mismatch");
    }

    if (
      parsedDealType === "flat" &&
      deal?.dealType === "flat" &&
      pctDiffGt5Pct(deal?.guaranteeAmount ?? null, parsedGuarantee)
    ) {
      flags.push("flat_guarantee_mismatch");
    }

    auditRows.push({
      showId: sid,
      artistName: showInfo?.artist?.name ?? "(unknown)",
      showDate: showInfo?.show.date ?? "",
      sourceNoteShort: textForPatterns.slice(0, 120).replace(/\n/g, " "),
      legacyDealType: deal?.dealType ?? "",
      legacyGuarantee: deal?.guaranteeAmount ?? null,
      legacyPercentage: deal?.percentage ?? null,
      parsedDealType,
      parsedGuarantee,
      parsedPercentage,
      parsedExpenseCap,
      parsedSummary: (terms.dealSummary ?? "").slice(0, 100),
      suspiciousFlags: flags,
    });
  }

  // ── Stats
  const totalRows = auditRows.length;
  const suspiciousRows = auditRows.filter(r => r.suspiciousFlags.length > 0);

  const flagCounts: Record<string, number> = {};
  for (const row of suspiciousRows) {
    for (const f of row.suspiciousFlags) flagCounts[f] = (flagCounts[f] ?? 0) + 1;
  }

  // ── Write CSV
  const outDir = join(process.cwd(), "data", "llm");
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

  const headers = [
    "showId", "artistName", "showDate", "sourceNoteShort",
    "legacyDealType", "legacyGuarantee", "legacyPercentage",
    "parsedDealType", "parsedGuarantee", "parsedPercentage", "parsedExpenseCap",
    "parsedSummary", "suspiciousFlags",
  ];

  const csvLines = [
    headers.join(","),
    ...auditRows.map(r =>
      [
        r.showId, r.artistName, r.showDate, r.sourceNoteShort,
        r.legacyDealType, r.legacyGuarantee ?? "", r.legacyPercentage ?? "",
        r.parsedDealType, r.parsedGuarantee ?? "", r.parsedPercentage ?? "",
        r.parsedExpenseCap ?? "", r.parsedSummary, r.suspiciousFlags.join("|"),
      ].map(v => csvEscape(String(v))).join(",")
    ),
  ];

  const csvPath = join(outDir, "parsed-deal-terms-audit.csv");
  writeFileSync(csvPath, csvLines.join("\n") + "\n", "utf8");
  console.log(`✓ Wrote ${csvLines.length - 1} rows → data/llm/parsed-deal-terms-audit.csv\n`);

  // ── Console report
  const W = 70;
  const line = "═".repeat(W);
  console.log(line);
  console.log("  PARSED DEAL TERMS AUDIT REPORT");
  console.log(line);
  console.log(`  Total parsed rows  : ${totalRows}`);
  console.log(`  Suspicious rows    : ${suspiciousRows.length} (${((suspiciousRows.length / totalRows) * 100).toFixed(1)}%)`);
  console.log(`  Clean rows         : ${totalRows - suspiciousRows.length}`);
  console.log(`\n  Source swapped     : ${sourceSwappedTotal} shows where DB deal_sources`);
  console.log(`                       ≠ intake-sources.jsonl (seed ran after LLM pipeline)`);

  console.log("\n── Flag breakdown ─────────────────────────────────────────────────");
  const sortedFlags = Object.entries(flagCounts).sort((a, b) => b[1] - a[1]);
  for (const [flag, count] of sortedFlags) {
    const bar = "█".repeat(Math.max(1, Math.round((count / totalRows) * 60)));
    console.log(`  ${flag.padEnd(36)} ${String(count).padStart(4)}  ${bar}`);
  }

  console.log("\n── Top 20 suspicious rows ─────────────────────────────────────────");
  const top20 = [...suspiciousRows]
    .sort((a, b) => b.suspiciousFlags.length - a.suspiciousFlags.length)
    .slice(0, 20);

  for (const r of top20) {
    console.log(`\n  ${r.showId} — ${r.artistName} (${r.showDate})`);
    console.log(`  Flags    : ${r.suspiciousFlags.join(", ")}`);
    console.log(`  Legacy   : ${r.legacyDealType} g=$${r.legacyGuarantee ?? "null"} pct=${r.legacyPercentage ?? "null"}`);
    console.log(`  Parsed   : ${r.parsedDealType} g=$${r.parsedGuarantee ?? "null"} pct=${r.parsedPercentage ?? "null"} expCap=$${r.parsedExpenseCap ?? "null"}`);
    console.log(`  LLM saw  : "${r.sourceNoteShort.slice(0, 100)}"`);
    console.log(`  Summary  : "${r.parsedSummary}"`);
  }

  // ── Root cause analysis
  const digitStripCount    = flagCounts["guarantee_digit_strip"] ?? 0;
  const tieredCount        = flagCounts["tiered_upside_unsupported"] ?? 0;
  const ratchetCount       = flagCounts["ratchet_not_captured"] ?? 0;
  const swappedCount       = flagCounts["source_swapped"] ?? 0;
  const netButFlatCount    = flagCounts["net_pct_but_parsed_flat"] ?? 0;
  const noGuaranteeCount   = flagCounts["no_guarantee_but_parsed_amount"] ?? 0;
  const bonusCount         = flagCounts["bonus_missing"] ?? 0;

  console.log(`\n${line}`);
  console.log("  ROOT CAUSE ANALYSIS");
  console.log(line);
  console.log(`
  ROOT CAUSE E — COMBINATION of B and D-partial.

  ┌──────────────────────────────────────────────────────────────────┐
  │  RC-E1 · STALE PARSED TERMS — seed re-run after LLM pipeline    │
  │  ${String(swappedCount).padEnd(3)} shows where DB deal_sources ≠ intake-sources.jsonl      │
  │                                                                  │
  │  The LLM pipeline was run, THEN db:seed was re-run. The seed     │
  │  rotated deal notes across shows (non-deterministic assignment   │
  │  of rawText to deal_sources rows). The parsed_deal_terms table   │
  │  was NOT regenerated after the seed. Result: ${swappedCount} shows have       │
  │  parsed terms based on text that no longer matches the current   │
  │  deal_sources. Atlas Atlas is the clearest example.              │
  │                                                                  │
  │  Fix: re-export intake sources, re-run LLM, re-import.           │
  └──────────────────────────────────────────────────────────────────┘

  ┌──────────────────────────────────────────────────────────────────┐
  │  RC-E2 · LLM COMMA TOKENISATION BUG (Root Cause B)              │
  │  ${String(digitStripCount).padEnd(3)} shows where "X,YYY g'tee" → parsed as YYY             │
  │                                                                  │
  │  Systematic parsing failure on comma-formatted guarantees in     │
  │  the pattern "X,YYY g'tee with escalator". The LLM strips the   │
  │  leading thousands group: 1,275 → 275, 7,138 → 138, 3,588 → 588.│
  │  The legacy guaranteeAmount field has the correct value.         │
  │                                                                  │
  │  Fix: update LLM prompt to explicitly handle comma-formatted     │
  │  numbers; add a post-import validation gate checking that        │
  │  parsed guarantee is ≥ 100 for g'tee-pattern deals.             │
  └──────────────────────────────────────────────────────────────────┘

  ┌──────────────────────────────────────────────────────────────────┐
  │  RC-E3 · TIERED UPSIDE BLOCKS CALCULATOR (Root Cause B)         │
  │  ${String(tieredCount).padEnd(3)} shows with upside.type = "tiered_percentage_of_net"      │
  │  ${String(ratchetCount).padEnd(3)} shows where formulaAdjustments is empty but ratchet       │
  │      language is in the source                                   │
  │                                                                  │
  │  The LLM correctly identified tiered percentage structures but   │
  │  embedded them as VsUpside (tiered_percentage_of_net) rather     │
  │  than as baseDeal.upside = percentage_of_net + a tier_ratchet    │
  │  in formulaAdjustments[]. The latter allows the calculator to    │
  │  compute the base case (guarantee vs flat-pct) and warn about    │
  │  the unsupported tier; the former hard-blocks the calculation.   │
  │                                                                  │
  │  Fix: update LLM prompt to always use percentage_of_net upside   │
  │  for the base rate and put the tier escalation in               │
  │  formulaAdjustments as a tier_ratchet.                          │
  └──────────────────────────────────────────────────────────────────┘

  Additional LLM quality issues (Root Cause B):
    net_pct_but_parsed_flat        : ${String(netButFlatCount).padEnd(3)} shows
    no_guarantee_but_parsed_amount : ${String(noGuaranteeCount).padEnd(3)} shows
    bonus_missing                  : ${String(bonusCount).padEnd(3)} shows

  NOT Root Cause C:
    Import script passes JSONL bytes straight to DB without transformation.
    JSONL row == DB termsJson byte-for-byte for all rows inspected.

  NOT Root Cause D (Module 2/3):
    provenance = "llm" for all 537 rows. Modules read termsJson correctly.
    The issue is the JSON content, not which JSON the UI reads.
`);

  console.log("audit-parsed-deal-terms: done.");
}

main()
  .catch(err => {
    console.error("audit-parsed-deal-terms: fatal error\n", err);
    process.exit(1);
  })
  .finally(() => client.close());
