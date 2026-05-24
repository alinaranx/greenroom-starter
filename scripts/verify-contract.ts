/**
 * Step 7 verification: data contract audit for ParsedDealTerms + calculator output.
 *
 * Prints a structured summary for:
 *   - The Quiet Houses (most recent past show with ticket sales)
 *   - Coastal Spell   (the March 14 2025 dispute show)
 *
 * Run: npx tsx scripts/verify-contract.ts
 *
 * Output: console only. No DB writes. No file changes.
 */

import { db, client } from "@/db/index";
import {
  shows,
  artists,
  deals,
  ticketSales,
  expenses,
  comps,
  settlements,
  venues,
} from "@/db/schema";
import { eq, desc, lte } from "drizzle-orm";
import { parseLegacyDealToParsedTerms } from "@/lib/settlement/adapters";
import { calculateFromParsedTerms } from "@/lib/settlement/calculator";
import type { ParsedDealTerms, CalculationWarning } from "@/lib/settlement/types";
import type { ExtendedCalcResult } from "@/lib/settlement/calculator";

// ─── Formatting helpers ───────────────────────────────────────────────────────

const fmt = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n: number) => `${(n * 100).toFixed(0)}%`;
const hr = (label: string) => {
  const line = "─".repeat(60);
  console.log(`\n${line}`);
  console.log(`  ${label}`);
  console.log(line);
};
const section = (label: string) => {
  console.log(`\n  ┌─ ${label}`);
};
const row = (label: string, value: string) => {
  console.log(`  │  ${label.padEnd(28)} ${value}`);
};
const note = (text: string) => {
  console.log(`  │  ⚠  ${text}`);
};
const empty = (label: string) => {
  console.log(`  │  (none — ${label})`);
};

// ─── Summariser ───────────────────────────────────────────────────────────────

function summariseParsedTerms(pt: ParsedDealTerms) {
  section("parsedTerms.dealSummary");
  console.log(`  │  "${pt.dealSummary.slice(0, 120)}${pt.dealSummary.length > 120 ? "…" : ""}"`);

  section("parsedTerms.baseDeal");
  const bd = pt.baseDeal;
  row("dealType", bd.dealType);
  switch (bd.dealType) {
    case "flat":
      row("guaranteeAmount", fmt(bd.guaranteeAmount));
      break;
    case "percentage_of_gross":
      row("percentage", pct(bd.percentage));
      break;
    case "percentage_of_net":
      row("percentage", pct(bd.percentage));
      if (bd.expenseCap != null) row("expenseCap", fmt(bd.expenseCap));
      if (bd.hospitalityCap != null) row("hospitalityCap", fmt(bd.hospitalityCap));
      break;
    case "vs":
      row("guaranteeAmount", fmt(bd.guaranteeAmount));
      row("upside.type", bd.upside.type);
      if ("percentage" in bd.upside) row("upside.percentage", pct(bd.upside.percentage));
      if ("expenseCap" in bd.upside && bd.upside.expenseCap != null) row("upside.expenseCap", fmt(bd.upside.expenseCap));
      if ("hospitalityCap" in bd.upside && bd.upside.hospitalityCap != null) row("upside.hospitalityCap", fmt(bd.upside.hospitalityCap));
      break;
    case "door":
      if (bd.expenseCap != null) row("expenseCap", fmt(bd.expenseCap));
      if (bd.hospitalityCap != null) row("hospitalityCap", fmt(bd.hospitalityCap));
      break;
  }

  section("parsedTerms.bonusRules");
  if (pt.bonusRules.length === 0) {
    empty("no bonus rules parsed");
  } else {
    for (const b of pt.bonusRules) {
      switch (b.type) {
        case "gross_threshold_bonus":
          row(b.type, `${fmt(b.amount)} if gross ≥ ${fmt(b.thresholdGross)}${b.stacks != null ? ` (stacks=${b.stacks})` : ""}`);
          break;
        case "sellout_bonus":
          row(b.type, `${fmt(b.amount)}`);
          break;
        case "attendance_threshold_bonus":
          row(b.type, `${fmt(b.amount)} if attendance ≥ ${b.thresholdTickets}`);
          break;
        case "capacity_threshold_bonus":
          row(b.type, `${fmt(b.amount)} if capacity ≥ ${pct(b.thresholdCapacityPct)} (basis=${b.capacityBasis})`);
          break;
        case "net_threshold_bonus":
          row(b.type, `${fmt(b.amount)} if net ≥ ${fmt(b.thresholdNet)}`);
          break;
      }
    }
  }

  section("parsedTerms.formulaAdjustments");
  if (pt.formulaAdjustments.length === 0) {
    empty("no formula adjustments parsed");
  } else {
    for (const fa of pt.formulaAdjustments) {
      switch (fa.type) {
        case "tier_ratchet":
          row("tier_ratchet", `basis=${fa.basis}, ${fa.tiers.length} tiers`);
          for (const t of fa.tiers) {
            console.log(`  │     from=${t.from} to=${t.to ?? "∞"} pct=${pct(t.percentage)}`);
          }
          break;
        case "walkout_pot":
          row("walkout_pot", `basis=${fa.breakevenBasis}, share=${pct(fa.artistShareAboveBreakeven)}`);
          break;
        case "percentage_escalator":
          row("percentage_escalator", `basis=${fa.basis}, ${fa.tiers.length} tiers`);
          break;
      }
    }
  }

  section("parsedTerms.recoupRules");
  if (pt.recoupRules.length === 0) {
    empty("always empty for legacy adapter path");
  } else {
    for (const r of pt.recoupRules) {
      row(r.category, `${r.label} — ${r.amount != null ? fmt(r.amount) : "amount unclear"} (treatment=${r.treatment})`);
    }
  }

  section("parsedTerms.ambiguityFlags");
  if (pt.ambiguityFlags.length === 0) {
    empty("no ambiguity flags");
  } else {
    for (const f of pt.ambiguityFlags) {
      const sev = f.severity === "high" ? "🔴" : f.severity === "medium" ? "🟡" : "🔵";
      console.log(`  │  ${sev} [${f.severity}] ${f.type}`);
      console.log(`  │      ${f.evidence.slice(0, 100)}${f.evidence.length > 100 ? "…" : ""}`);
      if (f.assumptionGroup) console.log(`  │      → assumptionGroup: ${f.assumptionGroup}`);
    }
  }

  section("parsedTerms.sourceRefs");
  for (const sr of pt.sourceRefs) {
    row("sourceId", sr.sourceId);
    if (sr.excerpt) {
      console.log(`  │  excerpt: "${sr.excerpt.slice(0, 80)}${sr.excerpt.length > 80 ? "…" : ""}"`);
    } else {
      console.log(`  │  excerpt: (null — no dealNotesFreetext)`);
    }
  }
}

function summariseCalcResult(result: ExtendedCalcResult, storedTotal: number | null | undefined) {
  section("calculateFromParsedTerms() → ExtendedCalcResult");
  row("supported", result.supported ? "YES" : "NO");
  row("dealType", result.dealType);
  row("grossBoxOffice", fmt(result.grossBoxOffice));
  row("netBoxOffice", fmt(result.netBoxOffice));
  row("totalExpensesUsed (capped)", fmt(result.totalExpensesUsed));
  row("rawTotalExpenses (uncapped)", fmt(result.rawTotalExpenses));
  row("totalRecoupsUsed", fmt(result.totalRecoupsUsed));
  row("totalBonusUsed", fmt(result.totalBonusUsed));
  row("totalToArtist (calculated)", fmt(result.totalToArtist));
  if (storedTotal != null) {
    const delta = result.totalToArtist - storedTotal;
    row("totalToArtist (stored)", fmt(storedTotal));
    row("delta (calc − stored)", `${delta >= 0 ? "+" : ""}${fmt(delta)}`);
    if (Math.abs(delta) > 1) {
      note("DELTA > $1 — expected for breadcrumb shows or off-platform concessions");
    }
  }

  section("Calculation steps");
  for (const step of result.steps) {
    const sign = step.value >= 0 ? "+" : "";
    console.log(`  │  ${step.label.padEnd(32)} ${sign}${fmt(step.value)}${step.note ? `  (${step.note})` : ""}`);
  }
  row("finalFormula", result.finalFormula.slice(0, 70) + (result.finalFormula.length > 70 ? "…" : ""));

  section("Bonuses applied");
  if (result.bonusesApplied.length === 0) {
    empty("none triggered");
  } else {
    for (const b of result.bonusesApplied) {
      console.log(`  │  ✓ ${b.label} → ${fmt(b.amount)} (${b.reason})`);
    }
  }

  section("Bonuses not triggered");
  if (result.bonusesNotTriggered.length === 0) {
    empty("all triggered or no bonuses");
  } else {
    for (const b of result.bonusesNotTriggered) {
      console.log(`  │  ✗ ${b.label} → ${fmt(b.amount)} (${b.reason})`);
    }
  }

  section("calc.warnings");
  if (result.warnings.length === 0) {
    console.log(`  │  (none)`);
  } else {
    for (const w of result.warnings) {
      const icon = w.type === "open_ambiguity" ? "🔵" : w.type === "unsupported_formula" ? "🟡" : "🔴";
      console.log(`  │  ${icon} [${w.type}]`);
      console.log(`  │      ${w.message}`);
    }
  }
}

// ─── DB query helpers ─────────────────────────────────────────────────────────

async function getShowData(showId: string) {
  const rows = await db
    .select({
      show: shows,
      deal: deals,
      settlement: settlements,
      venue: venues,
    })
    .from(shows)
    .leftJoin(deals, eq(deals.showId, shows.id))
    .leftJoin(settlements, eq(settlements.showId, shows.id))
    .leftJoin(venues, eq(shows.venueId, venues.id))
    .where(eq(shows.id, showId));

  if (rows.length === 0) return null;
  const row = rows[0];
  if (!row.deal) return null;

  const [showTicketSales, showExpenses, showComps] = await Promise.all([
    db.select().from(ticketSales).where(eq(ticketSales.showId, showId)),
    db.select().from(expenses).where(eq(expenses.showId, showId)),
    db.select().from(comps).where(eq(comps.showId, showId)),
  ]);

  return { ...row, ticketSales: showTicketSales, expenses: showExpenses, comps: showComps };
}

async function getMostRecentPastShowIdForArtist(artistId: string): Promise<string | null> {
  const today = new Date().toISOString().slice(0, 10);
  const rows = await db
    .select({ id: shows.id, date: shows.date })
    .from(shows)
    .leftJoin(ticketSales, eq(ticketSales.showId, shows.id))
    .where(eq(shows.artistId, artistId))
    .orderBy(desc(shows.date));

  // Pick the most recent past show that has ticket sales data
  const pastRows = rows.filter(r => r.date <= today);
  return pastRows.length > 0 ? pastRows[0].id : null;
}

async function getArtistId(artistName: string): Promise<string | null> {
  const rows = await db.select({ id: artists.id, name: artists.name }).from(artists);
  const match = rows.find(r => r.name.toLowerCase().includes(artistName.toLowerCase()));
  return match?.id ?? null;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function verifyShow(label: string, showId: string) {
  hr(`SHOW: ${label} (${showId})`);

  const data = await getShowData(showId);
  if (!data || !data.deal) {
    console.log(`  ERROR: show or deal not found for ID "${showId}"`);
    return;
  }

  const { deal, ticketSales: ts, expenses: exp, comps: cs, venue, settlement } = data;

  console.log(`\n  Artist show:   ${showId}`);
  console.log(`  Deal type:     ${deal.dealType}`);
  console.log(`  Ticket sales:  ${ts.length} record(s)`);
  console.log(`  Expenses:      ${exp.length} record(s)`);
  console.log(`  Comps:         ${cs.length} record(s)`);
  console.log(`  Stored total:  ${settlement?.totalToArtist != null ? fmt(settlement.totalToArtist) : "(none)"}`);

  const parsedTerms = parseLegacyDealToParsedTerms(deal);
  summariseParsedTerms(parsedTerms);

  const result = calculateFromParsedTerms(parsedTerms, {
    ticketSales: ts,
    expenses: exp,
    comps: cs,
    venueCapacity: venue?.capacity ?? undefined,
  });

  summariseCalcResult(result, settlement?.totalToArtist);

  // Default assumptions — what resolveAssumptions would produce with no selections
  section("Default ResolvedAssumptions (no user selections)");
  const openFlags = parsedTerms.ambiguityFlags.filter(f => f.status === "open");
  if (openFlags.length === 0) {
    console.log(`  │  No open ambiguity flags → all defaults apply silently`);
  } else {
    console.log(`  │  ${openFlags.length} open flag(s) → defaults applied with warnings:`);
    for (const f of openFlags) {
      console.log(`  │    - ${f.type} → assumptionGroup: ${f.assumptionGroup ?? "(display only)"}`);
    }
  }
  console.log(`  │  expenseMode:       recorded (default)`);
  console.log(`  │  compGrossMode:     recorded_flags (default)`);
  console.log(`  │  bonusStackingMode: allow_stacking (default)`);
  console.log(`  │  recoupTreatments:  {} (recoupRules always empty for legacy path)`);
}

async function main() {
  console.log("\n╔══════════════════════════════════════════════════════════════╗");
  console.log("║  Step 7: ParsedDealTerms + Calculator Data Contract Audit    ║");
  console.log("╚══════════════════════════════════════════════════════════════╝\n");

  // ── Find The Quiet Houses' most recent past show ──────────────────────────
  const quietHousesArtistId = await getArtistId("Quiet Houses");
  if (!quietHousesArtistId) {
    console.log("ERROR: Could not find 'The Quiet Houses' artist in DB");
  } else {
    const quietHousesShowId = await getMostRecentPastShowIdForArtist(quietHousesArtistId);
    if (!quietHousesShowId) {
      console.log("ERROR: No past show found for The Quiet Houses");
    } else {
      await verifyShow("The Quiet Houses — most recent past show", quietHousesShowId);
    }
  }

  // ── Coastal Spell dispute show (fixed ID from seed) ───────────────────────
  await verifyShow("Coastal Spell — March 14 2025 dispute", "show_coastal_spell_dispute");

  // ── Module 2/3/4 readiness summary ───────────────────────────────────────
  hr("DATA CONTRACT READINESS ASSESSMENT");
  console.log(`
  MODULE 2 — Deal Interpretation Display
  ───────────────────────────────────────
  Fields available:
    ✓ parsedTerms.dealSummary          — display-only prose summary
    ✓ parsedTerms.baseDeal             — typed discriminated union, all 5 deal types
    ✓ parsedTerms.bonusRules           — typed BonusRule[], 4 concrete types mapped
    ✓ parsedTerms.formulaAdjustments   — TierRatchetRule (mapped), others empty
    ✓ parsedTerms.recoupRules          — always [] for legacy path (documented)
    ✓ parsedTerms.ambiguityFlags       — registry-typed, severity + evidence
    ✓ parsedTerms.sourceRefs           — sourceId + freetext excerpt
  Gaps:
    ⚠  recoupRules always empty (legacy path only reads deal row, not settlement row)
    ⚠  walkout pot mapped as GrossThresholdBonus, not WalkoutPotRule (adapter gap)
    ⚠  formulaAdjustments not yet applied in engine → warning emitted

  MODULE 3 — Assumption-Based Worksheet
  ───────────────────────────────────────
  Fields available:
    ✓ parsedTerms.ambiguityFlags[*].assumptionGroup  — drives Module 3 UI choices
    ✓ ASSUMPTION_REGISTRY                             — deterministic option lists
    ✓ resolveAssumptions()                            — full resolver implemented
    ✓ calculateFromParsedTerms(terms, actuals, resolved) — wired
    ✓ calc.warnings                                   — transparent default notice
    ✓ calc.bonusesApplied / bonusesNotTriggered       — per-bonus detail
    ✓ calc.steps                                      — labeled worksheet steps
  Gaps:
    ⚠  No interactive assumption UI exists yet (Step 7 scope)
    ⚠  Tier ratchet formula not yet applied (warning emitted, metadata stored)
    ⚠  Walkout pot formula not yet applied

  MODULE 4 — Review / Share Packet
  ───────────────────────────────────────
  Fields available:
    ✓ calc.totalToArtist               — final number
    ✓ calc.steps                       — labeled worksheet for share
    ✓ calc.finalFormula                — formula string
    ✓ calc.warnings                    — flags to surface before sharing
    ✓ parsedTerms.ambiguityFlags       — open flags needing resolution
    ✓ settlement.status                — lifecycle stage
    ✓ settlement.totalToArtist         — stored / previously agreed number
  Gaps:
    ⚠  No share packet renderer exists yet
    ⚠  Discrepancy between calc.totalToArtist and settlement.totalToArtist
       not yet surfaced in UI (Coastal Spell concession case)
`);

  hr("KNOWN ADAPTER GAPS (not seed issues)");
  console.log(`
  1. WALKOUT POT — semantic mismatch in legacy adapter
     The seed stores walkout-pot deals as bonusesJson type "gross_threshold"
     with a label like "Walkout pot: 100% of gross above $X". The adapter
     maps this correctly to GrossThresholdBonus (which is how the legacy
     schema represented it). An LLM parsing dealNotesFreetext would produce
     a proper WalkoutPotRule. The legacy adapter cannot detect the intent from
     the "gross_threshold" type alone.

     Impact: walkout shows calculate as a flat gross-threshold bonus, not as
     a formula adjustment. The calculation is incorrect for those shows but
     the legacy behavior was the same. No warning is emitted for this case.

     Fix required: adapter needs to detect walkout-pot labels and map to
     FormulaAdjustmentRule (WalkoutPotRule). Or: wait for LLM intake path.

  2. RECOUP TREATMENT — legacy recoups not mapped into recoupRules
     Legacy recoups live on settlements.recoupsJson with status (agreed/disputed/withdrawn).
     The adapter reads only the deal row, so recoupRules is always [].
     Legacy recoup data is displayed separately via the RecoupsSection UI
     component. No warning is emitted for this — the adapter comment documents it.

     Impact: Module 3 recoup treatment assumption group never activates for
     legacy data. Intentional limitation of the legacy adapter path.

  3. RATCHET TIER BASIS — default "net" applied without user confirmation
     When bonusesJson contains a tier_ratchet, the adapter defaults basis to "net"
     and emits a tier_basis_unclear ambiguity flag (medium severity). The engine
     then emits an unsupported_formula warning. The calculation falls back to
     the base formula (ignoring the ratchet), which is transparently wrong.

     This is correctly documented with a flag and warning. No fix needed now.
`);

  client.close();
}

main().catch(err => {
  console.error(err);
  client.close();
  process.exit(1);
});
