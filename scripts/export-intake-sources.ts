/**
 * export-intake-sources
 *
 * Exports every show-with-deal to data/llm/intake-sources.jsonl for LLM parsing.
 * One JSONL line per show.
 *
 * Product principle enforced here:
 *   Intake sources (deal_sources rows) are the source of truth.
 *   Legacy structured deal fields (deals.*) are hints only — never authoritative.
 *
 * Source strategy:
 *   - If the show has real deal_sources rows, all of them are included as sources[].
 *   - If a show has no deal_sources rows, a synthetic source is emitted from
 *     deals.dealNotesFreetext so the LLM always has at least one text to parse.
 *     Synthetic sources are clearly marked { synthetic: true }.
 *   - Legacy structured fields are bundled into legacyHints with an explicit
 *     warning note instructing the LLM to treat them as secondary evidence only.
 *
 * Output: data/llm/intake-sources.jsonl
 *
 * Run:
 *   npx tsx scripts/export-intake-sources.ts
 */

import { db, client } from "@/db/index";
import { shows, artists, deals, dealSources } from "@/db/schema";
import { eq, asc, inArray } from "drizzle-orm";
import { writeFileSync, mkdirSync, existsSync } from "fs";
import { join } from "path";
import { computeIntakeHash } from "@/lib/settlement/intakeHash";

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * A single intake source entry in the export.
 * `id` is used as the sourceRefId that the LLM must cite in evidenceRefs /
 * sourceRefs when extracting a value from this document.
 */
type ExportSource = {
  id: string;
  sourceType: string;
  title: string | null;
  rawText: string;
  sourceDate: string | null;
  createdAt: string;
  /** True only when this source was synthesised from dealNotesFreetext
   *  because no real deal_sources rows existed for the show. */
  synthetic?: true;
};

/**
 * Legacy deal fields included as hints. The LLM must NOT treat these as
 * authoritative — they may conflict with or be less complete than the sources.
 * The _note field carries an explicit product-rule reminder.
 */
type LegacyHints = {
  _note: string;
  dealType: string;
  guaranteeAmount: number | null;
  percentage: number | null;
  percentageBasis: string | null;
  expenseCap: number | null;
  hospitalityCap: number | null;
  /** Raw JSON string from bonuses_json column, or null. May be incomplete —
   *  approximately half of deals store bonus details in freetext only. */
  bonusesJson: string | null;
};

/**
 * One JSONL row per show exported to data/llm/intake-sources.jsonl.
 *
 * `intakeHash` is a deterministic SHA-256 prefix (16 hex chars) of this row's
 * source snapshot (showId + dealId + sources). The LLM is instructed to copy
 * it verbatim into the ParsedDealTerms output so the import pipeline can detect
 * stale parsed terms if the DB sources change between export and import.
 */
export type IntakeSourceRow = {
  showId: string;
  dealId: string;
  artistName: string;
  showDate: string;
  /** Snapshot fingerprint — copy verbatim into ParsedDealTerms.intakeHash. */
  intakeHash: string;
  legacyHints: LegacyHints;
  sources: ExportSource[];
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Builds a readable plain-text summary of a deal's structured fields.
 * Used only as the rawText of a synthetic source when dealNotesFreetext is null.
 */
function buildStructuredSummary(deal: typeof deals.$inferSelect): string {
  const parts: string[] = [`Deal type: ${deal.dealType}`];

  if (deal.guaranteeAmount != null)
    parts.push(`Guarantee: $${deal.guaranteeAmount.toLocaleString("en-US")}`);
  if (deal.percentage != null) {
    const pct = `${(deal.percentage * 100).toFixed(0)}%`;
    const basis = deal.percentageBasis ?? "net";
    parts.push(`Percentage: ${pct} of ${basis}`);
  }
  if (deal.expenseCap != null)
    parts.push(`Expense cap: $${deal.expenseCap.toLocaleString("en-US")}`);
  if (deal.hospitalityCap != null)
    parts.push(`Hospitality cap: $${deal.hospitalityCap.toLocaleString("en-US")}`);
  if (deal.bonusesJson) {
    try {
      const bonuses = JSON.parse(deal.bonusesJson) as Array<{ label?: string; type?: string }>;
      if (Array.isArray(bonuses) && bonuses.length > 0) {
        const labels = bonuses.map((b) => b.label ?? b.type ?? "unknown").join("; ");
        parts.push(`Bonuses (structured): ${labels}`);
      }
    } catch {
      // Malformed bonusesJson — skip
    }
  }

  return (
    "[Synthesised from legacy structured fields — no freetext source available]\n\n" +
    parts.join("\n")
  );
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log("export-intake-sources: starting…\n");

  // ── 1. Load all shows that have a deal ──────────────────────────────────────
  const showsWithDeals = await db
    .select({
      show: shows,
      artist: artists,
      deal: deals,
    })
    .from(shows)
    .innerJoin(deals, eq(deals.showId, shows.id))
    .leftJoin(artists, eq(shows.artistId, artists.id))
    .orderBy(asc(shows.date));

  console.log(`  Found ${showsWithDeals.length} shows with deals`);

  // ── 2. Batch-load all deal_sources ─────────────────────────────────────────
  const allShowIds = showsWithDeals.map((r) => r.show.id);

  // Load in chunks to avoid SQLite IN clause limits on large data sets
  const CHUNK = 200;
  const allSourceRows: (typeof dealSources.$inferSelect)[] = [];
  for (let i = 0; i < allShowIds.length; i += CHUNK) {
    const chunk = allShowIds.slice(i, i + CHUNK);
    const rows = await db
      .select()
      .from(dealSources)
      .where(inArray(dealSources.showId, chunk))
      .orderBy(asc(dealSources.createdAt));
    allSourceRows.push(...rows);
  }

  // Group by showId for fast lookup
  const sourcesByShow = new Map<string, (typeof dealSources.$inferSelect)[]>();
  for (const src of allSourceRows) {
    const existing = sourcesByShow.get(src.showId) ?? [];
    existing.push(src);
    sourcesByShow.set(src.showId, existing);
  }

  console.log(`  Loaded ${allSourceRows.length} deal_sources rows`);

  // ── 3. Build JSONL rows ────────────────────────────────────────────────────
  let syntheticCount = 0;
  const jsonlLines: string[] = [];

  for (const { show, artist, deal } of showsWithDeals) {
    const realSources = sourcesByShow.get(show.id) ?? [];

    let sources: ExportSource[];

    if (realSources.length > 0) {
      // Use real deal_sources rows as-is
      sources = realSources.map((src) => ({
        id: src.id,
        sourceType: src.sourceType,
        title: src.title,
        rawText: src.rawText,
        sourceDate: src.sourceDate,
        createdAt: src.createdAt,
      }));
    } else {
      // No real sources — synthesise from dealNotesFreetext or structured fields
      syntheticCount++;
      const rawText = deal.dealNotesFreetext?.trim()
        ? deal.dealNotesFreetext.trim()
        : buildStructuredSummary(deal);

      sources = [
        {
          id: `synthetic:${show.id}`,
          sourceType: "internal_note",
          title: deal.dealNotesFreetext?.trim()
            ? "Deal notes (Mariana's freetext — primary deal description)"
            : "Synthesised from legacy structured fields (no freetext source available)",
          rawText,
          sourceDate: show.date,
          createdAt: deal.createdAt.toISOString(),
          synthetic: true,
        },
      ];
    }

    const legacyHints: LegacyHints = {
      _note:
        "HINT ONLY — do NOT treat these structured fields as authoritative. " +
        "Parse the sources[] above first. Use these values only as secondary " +
        "corroboration or to resolve ambiguity when source text is unclear. " +
        "Approximately 50% of deals store bonus details in freetext only " +
        "(bonusesJson may be incomplete or missing).",
      dealType: deal.dealType,
      guaranteeAmount: deal.guaranteeAmount,
      percentage: deal.percentage,
      percentageBasis: deal.percentageBasis,
      expenseCap: deal.expenseCap,
      hospitalityCap: deal.hospitalityCap,
      bonusesJson: deal.bonusesJson,
    };

    // Compute a deterministic hash of this source snapshot so the LLM can embed
    // it in ParsedDealTerms. The import pipeline uses it to detect stale rows.
    const intakeHash = computeIntakeHash({
      showId: show.id,
      dealId: deal.id,
      sources: sources.map((s) => ({
        id: s.id,
        sourceType: s.sourceType,
        rawText: s.rawText,
      })),
    });

    const row: IntakeSourceRow = {
      showId: show.id,
      dealId: deal.id,
      artistName: artist?.name ?? "(unknown artist)",
      showDate: show.date,
      intakeHash,
      legacyHints,
      sources,
    };

    jsonlLines.push(JSON.stringify(row));
  }

  // ── 4. Write output ────────────────────────────────────────────────────────
  const outDir = join(process.cwd(), "data", "llm");
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

  const outPath = join(outDir, "intake-sources.jsonl");
  writeFileSync(outPath, jsonlLines.join("\n") + "\n", "utf8");

  console.log(`\n  ✓ Wrote ${jsonlLines.length} rows → data/llm/intake-sources.jsonl`);
  if (syntheticCount > 0)
    console.log(
      `  ⚠  ${syntheticCount} show(s) had no deal_sources — synthetic source used`,
    );
  console.log(`\nexport-intake-sources: done.`);
}

main()
  .catch((err) => {
    console.error("export-intake-sources: fatal error\n", err);
    process.exit(1);
  })
  .finally(() => client.close());
