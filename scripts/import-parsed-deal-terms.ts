/**
 * import-parsed-deal-terms
 *
 * Reads data/llm/parsed-deal-terms.jsonl — one ParsedDealTerms JSON per line —
 * and upserts each record into the parsed_deal_terms table.
 *
 * Product principle enforced here:
 *   Parsed terms from the LLM are stored as the authoritative ParsedDealTerms.
 *   The import never mutates deals, ticket_sales, expenses, comps, or settlements.
 *
 * Validation gates (a line that fails any gate is skipped with a reason):
 *   1. Must be valid JSON.
 *   2. Must have schemaVersion === EXPECTED_SCHEMA_VERSION.
 *   3. Must have showId (string, non-empty).
 *   4. Must have baseDeal.dealType — one of the five known deal types.
 *   5. Must have dealSummary (string, non-empty).
 *   6. showId must exist in the shows table (no orphan imports).
 *
 * Upsert behaviour:
 *   - If a row already exists for showId: termsJson and updatedAt are updated.
 *     createdAt and id are preserved.
 *   - If no row exists for showId: new row inserted with generated id,
 *     createdAt = updatedAt = now.
 *
 * Output: console summary + optional --verbose flag for per-row detail.
 *
 * Run:
 *   npx tsx scripts/import-parsed-deal-terms.ts
 *   npx tsx scripts/import-parsed-deal-terms.ts --verbose
 */

import { db, client } from "@/db/index";
import { shows, dealSources, parsedDealTermsTable } from "@/db/schema";
import { eq, inArray } from "drizzle-orm";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import type { ParsedDealTerms } from "@/lib/settlement/types";
import { computeIntakeHash, loadIntakeHashes } from "@/lib/settlement/intakeHash";

// ─── Constants ────────────────────────────────────────────────────────────────

const EXPECTED_SCHEMA_VERSION = "parsed_deal_terms.v1";

const KNOWN_DEAL_TYPES = new Set([
  "flat",
  "percentage_of_gross",
  "percentage_of_net",
  "vs",
  "door",
]);

const INPUT_PATH = join(process.cwd(), "data", "llm", "parsed-deal-terms.jsonl");
const INTAKE_JSONL_PATH = join(process.cwd(), "data", "llm", "intake-sources.jsonl");

// ─── Types ────────────────────────────────────────────────────────────────────

type ValidationResult =
  | { ok: true; terms: ParsedDealTerms }
  | { ok: false; reason: string };

type UpsertResult = "inserted" | "updated" | "skipped";

type StaleHashResult = {
  showId: string;
  parsedHash: string;
  currentHash: string;
};

// ─── Validation ───────────────────────────────────────────────────────────────

/**
 * Validates a single parsed line. Returns the typed ParsedDealTerms on success
 * or a reason string on failure. Does not touch the database.
 */
function validateLine(raw: string, lineNum: number): ValidationResult {
  // Gate 1: valid JSON
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: `line ${lineNum}: invalid JSON` };
  }

  if (typeof parsed !== "object" || parsed === null) {
    return { ok: false, reason: `line ${lineNum}: top-level value is not an object` };
  }

  const obj = parsed as Record<string, unknown>;

  // Gate 2: schemaVersion
  if (obj.schemaVersion !== EXPECTED_SCHEMA_VERSION) {
    return {
      ok: false,
      reason:
        `line ${lineNum}: schemaVersion mismatch — ` +
        `expected "${EXPECTED_SCHEMA_VERSION}", got ${JSON.stringify(obj.schemaVersion)}`,
    };
  }

  // Gate 3: showId
  if (typeof obj.showId !== "string" || obj.showId.trim() === "") {
    return { ok: false, reason: `line ${lineNum}: missing or empty showId` };
  }

  // Gate 4: baseDeal.dealType
  const baseDeal = obj.baseDeal as Record<string, unknown> | undefined;
  if (
    typeof baseDeal !== "object" ||
    baseDeal === null ||
    typeof baseDeal.dealType !== "string" ||
    !KNOWN_DEAL_TYPES.has(baseDeal.dealType)
  ) {
    return {
      ok: false,
      reason:
        `line ${lineNum} (${obj.showId}): baseDeal.dealType is missing or unknown — ` +
        `got ${JSON.stringify(baseDeal?.dealType)}`,
    };
  }

  // Gate 5: dealSummary
  if (typeof obj.dealSummary !== "string" || obj.dealSummary.trim() === "") {
    return {
      ok: false,
      reason: `line ${lineNum} (${obj.showId}): missing or empty dealSummary`,
    };
  }

  return { ok: true, terms: obj as unknown as ParsedDealTerms };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function generateId(): string {
  // Simple collision-resistant ID without a uuid dependency
  return `pdt_llm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  const verbose = process.argv.includes("--verbose");
  const skipStale = process.argv.includes("--skip-stale");
  const strict = process.argv.includes("--strict");
  console.log("import-parsed-deal-terms: starting…\n");
  if (strict) {
    console.log("  Mode: --strict (exit 1 on intakeHash mismatch)\n");
  }

  // ── 0a. Load current intake hashes for source-snapshot validation ─────────
  const currentIntakeHashes = loadIntakeHashes(INTAKE_JSONL_PATH);
  if (currentIntakeHashes.size > 0) {
    console.log(`  Loaded ${currentIntakeHashes.size} intake hashes from intake-sources.jsonl`);
  } else {
    console.log(`  ⚠  intake-sources.jsonl not found or has no hashes — skipping hash validation`);
  }

  // ── 0. Check input file ────────────────────────────────────────────────────
  if (!existsSync(INPUT_PATH)) {
    console.error(
      `  ERROR: input file not found: ${INPUT_PATH}\n` +
        `  Run export:intake-sources first, send the JSONL to the LLM,\n` +
        `  save the LLM output as data/llm/parsed-deal-terms.jsonl, then re-run.`,
    );
    process.exit(1);
  }

  const fileContent = readFileSync(INPUT_PATH, "utf8");
  const rawLines = fileContent
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  console.log(`  Input: ${INPUT_PATH}`);
  console.log(`  Lines: ${rawLines.length}`);

  // ── 1. Validate all lines ──────────────────────────────────────────────────
  const valid: ParsedDealTerms[] = [];
  const skipped: { line: number; reason: string }[] = [];

  for (let i = 0; i < rawLines.length; i++) {
    const result = validateLine(rawLines[i], i + 1);
    if (result.ok) {
      valid.push(result.terms);
    } else {
      skipped.push({ line: i + 1, reason: result.reason });
    }
  }

  if (skipped.length > 0) {
    console.log(`\n  Validation failures (${skipped.length}):`);
    for (const s of skipped) {
      console.log(`    ✗ ${s.reason}`);
    }
  }

  if (valid.length === 0) {
    console.log("\n  No valid records to import. Exiting.");
    return;
  }

  // ── 2. Gate 6: verify showIds exist in DB ─────────────────────────────────
  const incomingShowIds = valid.map((t) => t.showId);
  const existingShows = await db
    .select({ id: shows.id })
    .from(shows)
    .where(inArray(shows.id, incomingShowIds));
  const knownShowIds = new Set(existingShows.map((s) => s.id));

  const orphaned = valid.filter((t) => !knownShowIds.has(t.showId));
  const toImport = valid.filter((t) => knownShowIds.has(t.showId));

  if (orphaned.length > 0) {
    console.log(`\n  Orphan showIds (${orphaned.length}) — skipped (show not in DB):`);
    for (const t of orphaned) {
      console.log(`    ✗ ${t.showId}`);
      skipped.push({ line: -1, reason: `showId ${t.showId} not found in shows table` });
    }
  }

  if (toImport.length === 0) {
    console.log("\n  No importable records remain after orphan check. Exiting.");
    return;
  }

  // ── 2b. Gate 7: intake hash mismatch check ─────────────────────────────────
  // If the parsed row includes intakeHash AND we have a current hash for that
  // showId from intake-sources.jsonl, compare them. A mismatch means db:seed
  // was re-run after the LLM pipeline — the parsed terms may not match the
  // current DB sources. Default: warn and still import. Use --skip-stale to
  // exclude mismatched rows from the import entirely.
  const staleRows: StaleHashResult[] = [];
  const finalToImport: ParsedDealTerms[] = [];

  for (const terms of toImport) {
    const parsedHash = (terms as ParsedDealTerms & { intakeHash?: string }).intakeHash;
    const currentHash = currentIntakeHashes.get(terms.showId);

    if (parsedHash && currentHash && parsedHash !== currentHash) {
      staleRows.push({ showId: terms.showId, parsedHash, currentHash });
      if (skipStale) {
        skipped.push({
          line: -1,
          reason:
            `showId ${terms.showId}: intakeHash mismatch — ` +
            `parsed=${parsedHash}, current=${currentHash} (skipped via --skip-stale)`,
        });
        continue; // Do not import this row
      }
    }
    finalToImport.push(terms);
  }

  if (staleRows.length > 0) {
    const action = skipStale ? "SKIPPED" : strict ? "ABORTING" : "IMPORTING ANYWAY";
    console.log(
      `\n  ⚠  SOURCE SNAPSHOT MISMATCH — ${staleRows.length} row(s) have stale intakeHash`,
    );
    console.log(
      `     This means db:seed was re-run after the LLM pipeline. The parsed terms`,
    );
    console.log(
      `     were generated from a different source snapshot than the current DB.`,
    );
    console.log(
      `     Action: ${action}. Use --skip-stale to exclude stale rows, or run`,
    );
    console.log(`     npm run sync:demo-intake after seed (db:reset:demo does this).`);
    if (verbose || staleRows.length <= 10) {
      for (const r of staleRows.slice(0, 20)) {
        console.log(`       ✗ ${r.showId}  parsed=${r.parsedHash}  current=${r.currentHash}`);
      }
      if (staleRows.length > 20) console.log(`       … and ${staleRows.length - 20} more`);
    }
    console.log(
      `\n     To fix: npm run sync:demo-intake, or re-export + LLM + re-import.\n`,
    );

    if (strict) {
      console.error(
        `import-parsed-deal-terms: aborted (${staleRows.length} stale intakeHash row(s)).`,
      );
      await client.close();
      process.exit(1);
    }
  }

  // ── 2c. Strict: live deal_sources hash must match parsed intakeHash ────────
  if (strict && finalToImport.length > 0) {
    const showIds = finalToImport.map((t) => t.showId);
    const sourceRows = await db
      .select()
      .from(dealSources)
      .where(inArray(dealSources.showId, showIds));

    const sourcesByShow = new Map<
      string,
      Array<{ id: string; sourceType: string; rawText: string }>
    >();
    for (const s of sourceRows) {
      let list = sourcesByShow.get(s.showId);
      if (!list) {
        list = [];
        sourcesByShow.set(s.showId, list);
      }
      list.push({ id: s.id, sourceType: s.sourceType, rawText: s.rawText });
    }

    const liveDrift: StaleHashResult[] = [];
    for (const terms of finalToImport) {
      const parsedHash = (terms as ParsedDealTerms & { intakeHash?: string })
        .intakeHash;
      if (!parsedHash) continue;
      const sources = sourcesByShow.get(terms.showId) ?? [];
      const liveHash = computeIntakeHash({
        showId: terms.showId,
        dealId: `deal_${terms.showId}`,
        sources,
      });
      if (liveHash !== parsedHash) {
        liveDrift.push({
          showId: terms.showId,
          parsedHash,
          currentHash: liveHash,
        });
      }
    }

    if (liveDrift.length > 0) {
      console.error(
        `\n  ✗ LIVE DB SOURCE DRIFT — ${liveDrift.length} show(s): deal_sources ≠ parsed intakeHash`,
      );
      console.error(`     Run npm run sync:demo-intake after seed, then re-import.`);
      for (const r of liveDrift.slice(0, 15)) {
        console.error(
          `       ${r.showId}  parsed=${r.parsedHash}  live=${r.currentHash}`,
        );
      }
      if (liveDrift.length > 15) {
        console.error(`       … and ${liveDrift.length - 15} more`);
      }
      await client.close();
      process.exit(1);
    }
    console.log(
      `  ✓ Live deal_sources hashes match parsed intakeHash (${finalToImport.length} shows)`,
    );
  }

  // ── 3. Load existing parsed_deal_terms rows for upsert decision ───────────
  const existingRows = await db
    .select({ id: parsedDealTermsTable.id, showId: parsedDealTermsTable.showId, createdAt: parsedDealTermsTable.createdAt })
    .from(parsedDealTermsTable)
    .where(inArray(parsedDealTermsTable.showId, finalToImport.map((t) => t.showId)));

  const existingByShowId = new Map(existingRows.map((r) => [r.showId, r]));

  // ── 4. Upsert ──────────────────────────────────────────────────────────────
  let inserted = 0;
  let updated = 0;
  const now = nowIso();

  for (const terms of finalToImport) {
    const termsJson = JSON.stringify(terms);
    const existing = existingByShowId.get(terms.showId);

    let result: UpsertResult;

    if (existing) {
      // Update: preserve existing id and createdAt; bump updatedAt
      await db
        .update(parsedDealTermsTable)
        .set({ termsJson, updatedAt: now })
        .where(eq(parsedDealTermsTable.showId, terms.showId));
      updated++;
      result = "updated";
    } else {
      // Insert: generate new id, set both timestamps
      const newId = generateId();
      await db.insert(parsedDealTermsTable).values({
        id: newId,
        showId: terms.showId,
        termsJson,
        createdAt: now,
        updatedAt: now,
      });
      inserted++;
      result = "inserted";
    }

    if (verbose) {
      const tag = result === "inserted" ? "INSERT" : "UPDATE";
      const artist = (terms as ParsedDealTerms & { artistName?: string }).artistName ?? "";
      console.log(`    [${tag}] ${terms.showId}${artist ? ` (${artist})` : ""}`);
    }
  }

  // ── 5. Summary ────────────────────────────────────────────────────────────
  console.log(`\n  ✓ Imported ${finalToImport.length} records:`);
  console.log(`      inserted : ${inserted}`);
  console.log(`      updated  : ${updated}`);
  if (staleRows.length > 0) {
    const staleStatus = skipStale ? "skipped (--skip-stale)" : "imported with warning";
    console.log(`      stale hash : ${staleRows.length} (${staleStatus})`);
  }
  if (skipped.length > 0)
    console.log(`      skipped  : ${skipped.length}`);

  console.log(`\nimport-parsed-deal-terms: done.`);
}

main()
  .catch((err) => {
    console.error("import-parsed-deal-terms: fatal error\n", err);
    process.exit(1);
  })
  .finally(() => client.close());
