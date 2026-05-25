/**
 * verify-demo-db
 *
 * Read-only checks that the committed demo database matches the frozen LLM
 * fixtures in data/llm/. Use before opening a PR or after cloning to confirm
 * reviewers can run `npm run dev` without calling an LLM or running db:reset:demo.
 *
 * Run:
 *   npm run verify:demo
 *   DATABASE_URL=file:./data/greenroom.db npm run verify:demo
 */

import { createHash } from "crypto";
import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { db, client } from "@/db/index";
import { shows, deals, dealSources, parsedDealTermsTable, settlements } from "@/db/schema";
import { eq, asc } from "drizzle-orm";
import { computeIntakeHash, loadIntakeHashes } from "@/lib/settlement/intakeHash";
import type { ParsedDealTerms } from "@/lib/settlement/types";

const ROOT = join(__dirname, "..");
const DB_PATH = process.env.DATABASE_URL ?? "file:./data/greenroom.db";
const PARSED_JSONL = join(ROOT, "data/llm/parsed-deal-terms.jsonl");
const INTAKE_JSONL = join(ROOT, "data/llm/intake-sources.jsonl");
const COASTAL_SHOW_ID = "show_coastal_spell_dispute";
const EXPECTED_PARSED_COUNT = 537;

type CheckResult = { name: string; ok: boolean; detail: string };

const results: CheckResult[] = [];

function pass(name: string, detail: string) {
  results.push({ name, ok: true, detail });
}

function fail(name: string, detail: string) {
  results.push({ name, ok: false, detail });
}

/** Compare fixture vs DB terms ignoring import timestamp churn. */
function termsFingerprint(terms: ParsedDealTerms): string {
  const clone = { ...terms } as Record<string, unknown>;
  delete clone.createdAt;
  delete clone.updatedAt;
  return JSON.stringify(clone);
}

function loadParsedFixture(): Map<string, ParsedDealTerms> {
  const map = new Map<string, ParsedDealTerms>();
  if (!existsSync(PARSED_JSONL)) return map;
  const content = readFileSync(PARSED_JSONL, "utf8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const row = JSON.parse(trimmed) as ParsedDealTerms;
    if (row.showId) map.set(row.showId, row);
  }
  return map;
}

function sha256File(path: string): string | null {
  if (!existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16);
}

async function main() {
  console.log("verify-demo-db: starting…\n");
  console.log(`  Database: ${DB_PATH}`);

  if (!existsSync(join(ROOT, "data/greenroom.db")) && DB_PATH.includes("greenroom.db")) {
    fail("data/greenroom.db exists", "Missing committed demo database file.");
  } else {
    pass("data/greenroom.db exists", "Found data/greenroom.db");
  }

  const fixtureParsed = loadParsedFixture();
  if (fixtureParsed.size === 0) {
    fail("parsed-deal-terms.jsonl", `Missing or empty: ${PARSED_JSONL}`);
  } else {
    pass(
      "parsed-deal-terms.jsonl",
      `${fixtureParsed.size} fixture rows loaded`,
    );
  }

  const fixtureIntakeHashes = loadIntakeHashes(INTAKE_JSONL);
  if (fixtureIntakeHashes.size === 0) {
    fail("intake-sources.jsonl", `Missing or empty: ${INTAKE_JSONL}`);
  } else {
    pass(
      "intake-sources.jsonl",
      `${fixtureIntakeHashes.size} intake hashes loaded`,
    );
  }

  const dbParsed = await db.select().from(parsedDealTermsTable);
  const dbShows = await db.select({ id: shows.id }).from(shows);
  const dbDeals = await db.select().from(deals);
  const dbSources = await db
    .select()
    .from(dealSources)
    .orderBy(asc(dealSources.showId), asc(dealSources.id));

  if (dbParsed.length === EXPECTED_PARSED_COUNT) {
    pass("parsed_deal_terms row count", `${dbParsed.length} rows`);
  } else {
    fail(
      "parsed_deal_terms row count",
      `Expected ${EXPECTED_PARSED_COUNT}, got ${dbParsed.length}`,
    );
  }

  // ── 1. DB parsed terms match committed JSONL fixture ─────────────────────
  let parsedMismatch = 0;
  let parsedMissingInDb = 0;
  const mismatchSamples: string[] = [];

  for (const [showId, fixture] of fixtureParsed) {
    const row = dbParsed.find((r) => r.showId === showId);
    if (!row) {
      parsedMissingInDb++;
      continue;
    }
    let dbTerms: ParsedDealTerms;
    try {
      dbTerms = JSON.parse(row.termsJson) as ParsedDealTerms;
    } catch {
      parsedMismatch++;
      if (mismatchSamples.length < 5) {
        mismatchSamples.push(`${showId} (invalid JSON in DB)`);
      }
      continue;
    }
    if (termsFingerprint(fixture) !== termsFingerprint(dbTerms)) {
      parsedMismatch++;
      if (mismatchSamples.length < 5) {
        mismatchSamples.push(showId);
      }
    }
  }

  const extraInDb = dbParsed.filter((r) => !fixtureParsed.has(r.showId)).length;

  if (parsedMissingInDb === 0 && parsedMismatch === 0 && extraInDb === 0) {
    pass(
      "parsed terms ↔ JSONL fixture",
      "All rows match (ignoring createdAt/updatedAt)",
    );
  } else {
    fail(
      "parsed terms ↔ JSONL fixture",
      `missing=${parsedMissingInDb} mismatch=${parsedMismatch} extra=${extraInDb}` +
        (mismatchSamples.length ? ` e.g. ${mismatchSamples.join(", ")}` : ""),
    );
  }

  // ── 2. intakeHash in DB matches fixture snapshot ─────────────────────────
  let intakeHashMismatch = 0;
  const intakeSamples: string[] = [];

  for (const row of dbParsed) {
    const expected = fixtureIntakeHashes.get(row.showId);
    if (!expected) continue;
    let terms: ParsedDealTerms & { intakeHash?: string };
    try {
      terms = JSON.parse(row.termsJson) as ParsedDealTerms & { intakeHash?: string };
    } catch {
      continue;
    }
    if (terms.intakeHash !== expected) {
      intakeHashMismatch++;
      if (intakeSamples.length < 5) intakeSamples.push(row.showId);
    }
  }

  if (intakeHashMismatch === 0) {
    pass(
      "intakeHash ↔ intake-sources.jsonl",
      "Every parsed row matches the fixture snapshot hash",
    );
  } else {
    fail(
      "intakeHash ↔ intake-sources.jsonl",
      `${intakeHashMismatch} rows differ` +
        (intakeSamples.length ? ` e.g. ${intakeSamples.join(", ")}` : ""),
    );
  }

  // ── 3. Live deal_sources hash vs fixture (detect post-fixture re-seed) ───
  const sourcesByShow = new Map<
    string,
    { dealId: string; sources: Array<{ id: string; sourceType: string; rawText: string }> }
  >();
  for (const s of dbSources) {
    const dealId = `deal_${s.showId}`;
    let entry = sourcesByShow.get(s.showId);
    if (!entry) {
      entry = { dealId, sources: [] };
      sourcesByShow.set(s.showId, entry);
    }
    entry.sources.push({
      id: s.id,
      sourceType: s.sourceType,
      rawText: s.rawText,
    });
  }

  let liveIntakeDrift = 0;
  const driftSamples: string[] = [];
  for (const [showId, expectedHash] of fixtureIntakeHashes) {
    const entry = sourcesByShow.get(showId);
    if (!entry) {
      liveIntakeDrift++;
      if (driftSamples.length < 5) driftSamples.push(`${showId} (no sources)`);
      continue;
    }
    const liveHash = computeIntakeHash({
      showId,
      dealId: entry.dealId,
      sources: entry.sources,
    });
    if (liveHash !== expectedHash) {
      liveIntakeDrift++;
      if (driftSamples.length < 5) driftSamples.push(showId);
    }
  }

  if (liveIntakeDrift === 0) {
    pass(
      "deal_sources ↔ fixture intake snapshot",
      "DB sources still match the LLM export snapshot",
    );
  } else {
    fail(
      "deal_sources ↔ fixture intake snapshot",
      `${liveIntakeDrift} shows drifted (often after db:reset:demo without re-export). ` +
        `Settlement still uses JSONL parsed terms; legacy deal cards may disagree. ` +
        (driftSamples.length ? `e.g. ${driftSamples.join(", ")}` : ""),
    );
  }

  // ── 4. Coastal Spell narrative show ──────────────────────────────────────
  const coastalShow = await db
    .select()
    .from(shows)
    .where(eq(shows.id, COASTAL_SHOW_ID));
  const coastalSettlement = await db
    .select()
    .from(settlements)
    .where(eq(settlements.showId, COASTAL_SHOW_ID));
  const coastalParsed = dbParsed.find((r) => r.showId === COASTAL_SHOW_ID);

  if (coastalShow.length === 1 && coastalShow[0].date === "2025-03-14") {
    pass("Coastal Spell show date", "2025-03-14");
  } else {
    fail(
      "Coastal Spell show date",
      coastalShow.length
        ? `Expected 2025-03-14, got ${coastalShow[0]?.date ?? "—"}`
        : "show_coastal_spell_dispute missing",
    );
  }

  if (coastalSettlement.length === 1 && coastalSettlement[0].status === "disputed") {
    pass("Coastal Spell settlement", "status=disputed");
  } else {
    fail(
      "Coastal Spell settlement",
      coastalSettlement.length
        ? `Expected disputed, got ${coastalSettlement[0]?.status}`
        : "settlement missing",
    );
  }

  if (coastalParsed) {
    const terms = JSON.parse(coastalParsed.termsJson) as ParsedDealTerms & {
      intakeHash?: string;
    };
    const expected = fixtureIntakeHashes.get(COASTAL_SHOW_ID);
    if (terms.baseDeal?.dealType === "vs" && terms.intakeHash === expected) {
      pass("Coastal Spell parsed terms", "vs deal + intakeHash matches fixture");
    } else {
      fail(
        "Coastal Spell parsed terms",
        `dealType=${terms.baseDeal?.dealType} hash=${terms.intakeHash} expected=${expected}`,
      );
    }
  } else {
    fail("Coastal Spell parsed terms", "No parsed_deal_terms row");
  }

  // ── 5. Fixture file fingerprints (informational) ───────────────────────
  const parsedFixtureHash = sha256File(PARSED_JSONL);
  const intakeFixtureHash = sha256File(INTAKE_JSONL);
  if (parsedFixtureHash && intakeFixtureHash) {
    pass(
      "fixture fingerprints",
      `parsed-deal-terms.jsonl sha256:${parsedFixtureHash} · intake-sources.jsonl sha256:${intakeFixtureHash}`,
    );
  }

  console.log("\n══════════════════════════════════════════════════════════");
  console.log("  DEMO DB VERIFICATION");
  console.log("══════════════════════════════════════════════════════════\n");

  let failed = 0;
  for (const r of results) {
    const icon = r.ok ? "✓" : "✗";
    console.log(`  ${icon} ${r.name}`);
    console.log(`      ${r.detail}`);
    if (!r.ok) failed++;
  }

  console.log(
    `\n  Shows: ${dbShows.length} · Deals: ${dbDeals.length} · Parsed: ${dbParsed.length}\n`,
  );

  if (failed > 0) {
    console.log(`verify-demo-db: FAILED (${failed} check(s))\n`);
    await client.close();
    process.exit(1);
  }

  console.log("verify-demo-db: PASSED — safe for reviewer clone-and-run (npm run dev)\n");
  await client.close();
}

main().catch(async (err) => {
  console.error("verify-demo-db: fatal error\n", err);
  await client.close();
  process.exit(1);
});
