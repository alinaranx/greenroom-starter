/**
 * sync-demo-from-intake
 *
 * Aligns shows, deals, and deal_sources with data/llm/intake-sources.jsonl —
 * the frozen snapshot the LLM parsed. Run after db:seed and before
 * import-parsed-deal-terms in the db:reset:demo pipeline so intake hashes,
 * legacy deal rows, and show dates match the committed fixtures.
 *
 * Run:
 *   npm run sync:demo-intake
 *   npx tsx scripts/sync-demo-from-intake.ts
 */

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { db, client } from "@/db/index";
import { shows, deals, dealSources } from "@/db/schema";
import { eq } from "drizzle-orm";
import { computeIntakeHash } from "@/lib/settlement/intakeHash";

const INTAKE_JSONL = join(process.cwd(), "data", "llm", "intake-sources.jsonl");

type LegacyHints = {
  dealType: string;
  guaranteeAmount: number | null;
  percentage: number | null;
  percentageBasis: string | null;
  expenseCap: number | null;
  hospitalityCap: number | null;
  bonusesJson: string | null;
};

type IntakeRow = {
  showId: string;
  dealId: string;
  showDate: string;
  intakeHash?: string;
  legacyHints: LegacyHints;
  sources: Array<{
    id: string;
    sourceType: string;
    title: string | null;
    rawText: string;
    sourceDate: string | null;
    createdAt: string;
    synthetic?: true;
  }>;
};

function parseShowDate(s: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return new Date();
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setHours(12, 0, 0, 0);
  return d;
}

function primaryNoteText(sources: IntakeRow["sources"]): string {
  const real = sources.filter((s) => !s.synthetic);
  const pick = real.length > 0 ? real[0] : sources[0];
  return pick?.rawText ?? "";
}

async function main() {
  console.log("sync-demo-from-intake: starting…\n");

  if (!existsSync(INTAKE_JSONL)) {
    console.error(`  ERROR: missing ${INTAKE_JSONL}`);
    process.exit(1);
  }

  const rows: IntakeRow[] = [];
  for (const line of readFileSync(INTAKE_JSONL, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    rows.push(JSON.parse(trimmed) as IntakeRow);
  }

  console.log(`  Loaded ${rows.length} intake rows`);

  let showsUpdated = 0;
  let dealsUpdated = 0;
  let sourcesReplaced = 0;
  let hashMismatches = 0;

  for (const row of rows) {
    const showAt = parseShowDate(row.showDate);

    await db
      .update(shows)
      .set({ date: row.showDate, createdAt: showAt })
      .where(eq(shows.id, row.showId));
    showsUpdated++;

    const hints = row.legacyHints;
    const noteText = primaryNoteText(row.sources);

    await db
      .update(deals)
      .set({
        dealType: hints.dealType as typeof deals.$inferInsert.dealType,
        guaranteeAmount: hints.guaranteeAmount,
        percentage: hints.percentage,
        percentageBasis: hints.percentageBasis as typeof deals.$inferInsert.percentageBasis,
        expenseCap: hints.expenseCap,
        hospitalityCap: hints.hospitalityCap,
        bonusesJson: hints.bonusesJson,
        dealNotesFreetext: noteText || null,
        createdAt: showAt,
      })
      .where(eq(deals.showId, row.showId));
    dealsUpdated++;

    await db.delete(dealSources).where(eq(dealSources.showId, row.showId));

    for (const src of row.sources) {
      await db.insert(dealSources).values({
        id: src.id,
        showId: row.showId,
        sourceType: src.sourceType as typeof dealSources.$inferInsert.sourceType,
        title: src.title,
        rawText: src.rawText,
        sourceDate: src.sourceDate,
        createdAt: src.createdAt,
      });
    }
    sourcesReplaced += row.sources.length;

    const liveHash = computeIntakeHash({
      showId: row.showId,
      dealId: row.dealId,
      sources: row.sources.map((s) => ({
        id: s.id,
        sourceType: s.sourceType,
        rawText: s.rawText,
      })),
    });

    if (row.intakeHash && liveHash !== row.intakeHash) {
      hashMismatches++;
      if (hashMismatches <= 5) {
        console.log(
          `  ⚠  ${row.showId}: hash ${liveHash} ≠ fixture ${row.intakeHash}`,
        );
      }
    }
  }

  console.log(`\n  ✓ Updated ${showsUpdated} shows (dates from fixture)`);
  console.log(`  ✓ Updated ${dealsUpdated} deals (legacyHints + source text)`);
  console.log(`  ✓ Wrote ${sourcesReplaced} deal_sources rows`);

  if (hashMismatches > 0) {
    console.error(
      `\n  ERROR: ${hashMismatches} intake hash(es) still mismatch after sync.`,
    );
    await client.close();
    process.exit(1);
  }

  console.log("\nsync-demo-from-intake: done.\n");
  await client.close();
}

main().catch(async (err) => {
  console.error("sync-demo-from-intake: fatal error\n", err);
  await client.close();
  process.exit(1);
});
