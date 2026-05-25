/**
 * intakeHash — deterministic snapshot fingerprint for an intake-sources row.
 *
 * Purpose
 * ───────
 * The LLM parsing pipeline is order-sensitive:
 *   1. export:intake-sources  → intake-sources.jsonl
 *   2. LLM run               → parsed-deal-terms.jsonl  (reads from step 1)
 *   3. import:parsed-deal-terms → DB (writes parsed_deal_terms table)
 *
 * If db:seed is re-run between steps 1 and 3, the deal_sources rawText in the
 * DB rotates across shows (seed is non-deterministic). The parsed terms in
 * parsed-deal-terms.jsonl were generated from the step-1 snapshot, not from
 * the current DB state. Without a hash, this mismatch is silent.
 *
 * This module provides a canonical hash of the source snapshot so the import
 * and audit scripts can detect stale parsed terms.
 *
 * Hash input
 * ──────────
 * SHA-256 of a deterministic JSON encoding of:
 *   { showId, dealId, sources: [{ id, sourceType, rawText }] }
 * where sources[] is sorted by `id` to ensure stable ordering.
 *
 * Only the first 16 hex characters are kept (64-bit prefix) — sufficient to
 * detect any real swap or mutation; not intended as a cryptographic guarantee.
 *
 * Usage
 * ─────
 *   import { computeIntakeHash, loadIntakeHashes } from "@/lib/settlement/intakeHash";
 */

import { createHash } from "crypto";

export type IntakeHashInput = {
  showId: string;
  dealId: string;
  sources: Array<{
    id: string;
    sourceType: string;
    rawText: string;
  }>;
};

/**
 * Compute the deterministic intake hash for one show's source snapshot.
 * Sources are sorted by id so the result is independent of row ordering.
 */
export function computeIntakeHash(input: IntakeHashInput): string {
  const canonical = JSON.stringify({
    showId: input.showId,
    dealId: input.dealId,
    sources: input.sources
      .slice()
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((s) => ({ id: s.id, sourceType: s.sourceType, rawText: s.rawText })),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 16);
}

/**
 * Load intake-sources.jsonl and return a Map<showId, intakeHash>.
 *
 * If the JSONL file doesn't exist or a line fails to parse, that entry is
 * silently skipped (the caller must decide how to handle absent hashes).
 *
 * The hash is computed from the JSONL content (not from the current DB), so
 * this always reflects the snapshot the LLM actually received.
 */
export function loadIntakeHashes(jsonlPath: string): Map<string, string> {
  const map = new Map<string, string>();

  let content: string;
  try {
    // Dynamic require so callers in non-Node environments can tree-shake this.
    // In practice this module is scripts-only.
    const { readFileSync, existsSync } = require("fs") as typeof import("fs");
    if (!existsSync(jsonlPath)) return map;
    content = readFileSync(jsonlPath, "utf8");
  } catch {
    return map;
  }

  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const row = JSON.parse(trimmed) as {
        showId?: string;
        dealId?: string;
        intakeHash?: string;
        sources?: Array<{ id: string; sourceType: string; rawText: string }>;
      };
      if (!row.showId) continue;

      // Prefer the pre-computed hash embedded in the JSONL row (export writes it).
      // Fall back to computing it on-the-fly for older JSONL files that predate this feature.
      if (row.intakeHash) {
        map.set(row.showId, row.intakeHash);
      } else if (row.sources && row.dealId) {
        map.set(
          row.showId,
          computeIntakeHash({
            showId: row.showId,
            dealId: row.dealId,
            sources: row.sources,
          }),
        );
      }
    } catch {
      // Malformed JSONL line — skip
    }
  }

  return map;
}
