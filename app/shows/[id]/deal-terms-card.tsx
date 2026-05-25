"use client";

/**
 * DealTermsCard — client component for the Deal terms card on /shows/[id].
 *
 * State managed here:
 *   view              — "deal_terms" | "source_intake" (Module 1 toggle)
 *   isAiAnalysisOpen  — opens the full AI Deal Analysis modal (Module 2)
 *   dismissedFlagIds  — session-only Set of dismissed ambiguity flag IDs
 *
 * deal_terms view (default):
 *   - Structured deal fields grid (Guarantee, %, Expense cap, Hosp cap)
 *   - Legacy bonuses block (from bonusesJson, preserved for reference)
 *   - AI deal analysis folded card (compact summary + expand icon)
 *
 * source_intake view:
 *   - Tab switcher + source cards rendered from dealSources (fixed height, scrollable)
 *   - "Back to deal terms" button in header
 *
 * AI Analysis modal (Module 2 expanded):
 *   - Fixed overlay with backdrop blur/dim
 *   - A. Interpreted deal terms from parsedTerms.baseDeal
 *   - B. Parsed bonus rules with earned / not-earned status
 *   - C. Parsed recoup rules
 *   - D. Dismissible ambiguity/risk flags (session-only, no DB write)
 */

import { useState } from "react";
import {
  FileText,
  ArrowLeft,
  TrendingUp,
  AlertTriangle,
  Maximize2,
  X,
} from "lucide-react";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { DealTypeBadge } from "@/components/ui/badge";
import {
  SourceIntakeContent,
  buildSourceLabel,
  type SourceItem,
} from "./source-intake";
import type {
  ParsedDealTerms,
  RecoupRule,
  AmbiguityFlag,
  AmbiguitySeverity,
  BonusRule,
  BaseDeal,
} from "@/lib/settlement/types";
import type { Deal, Bonus } from "@/db/schema";
import { formatMoney } from "@/lib/format";

type View = "deal_terms" | "source_intake";

// ─── Main card ────────────────────────────────────────────────────────────────

export function DealTermsCard({
  deal,
  dealSources,
  parsedTerms,
  bonuses,
  grossSoFar,
  totalTickets,
  totalFees,
  totalExpenses,
}: {
  deal: Deal | null;
  dealSources: SourceItem[];
  parsedTerms: ParsedDealTerms | null;
  bonuses: Bonus[];
  grossSoFar: number;
  totalTickets: number;
  totalFees: number;
  totalExpenses: number;
}) {
  const [view, setView] = useState<View>("deal_terms");
  const [isAiAnalysisOpen, setIsAiAnalysisOpen] = useState(false);
  const [dismissedFlagIds, setDismissedFlagIds] = useState<Set<string>>(
    new Set(),
  );

  const hasSources = dealSources.length > 0;
  // Net = gross minus ticketing fees minus passed-through expenses
  const netSoFar = grossSoFar - totalFees - totalExpenses;

  function dismissFlag(id: string) {
    setDismissedFlagIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }

  return (
    <>
      <Card className="md:col-span-2">
        <CardHeader>
          <div>
            <CardTitle>Deal terms</CardTitle>
            <CardDescription>
              {view === "source_intake"
                ? "Raw documents this deal was negotiated from."
                : "What was negotiated. Mariana enters this from the email thread with the agent."}
            </CardDescription>
          </div>

          {/* Right slot: deal type badge + source intake toggle */}
          <div className="flex items-center gap-2">
            {view === "source_intake" ? (
              <button
                onClick={() => setView("deal_terms")}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-ink-500 hover:text-ink-900 transition-colors px-2 py-1 rounded hover:bg-ink-100/60"
              >
                <ArrowLeft className="h-3 w-3" />
                Back to deal terms
              </button>
            ) : (
              <>
                {deal && <DealTypeBadge type={deal.dealType} />}
                {hasSources && (
                  <button
                    onClick={() => setView("source_intake")}
                    className="inline-flex items-center gap-1 text-[11px] font-medium text-ink-500 hover:text-ink-900 transition-colors px-2 py-1 rounded hover:bg-ink-100/60"
                  >
                    <FileText className="h-3 w-3" />
                    Source intake ({dealSources.length})
                  </button>
                )}
              </>
            )}
          </div>
        </CardHeader>

        <CardContent className={view === "source_intake" ? "pt-0" : "space-y-5"}>
          {view === "source_intake" ? (
            // SourceIntakeContent manages its own fixed height internally
            // (tab bar outside + h-[340px] scroll area inside).
            <SourceIntakeContent sources={dealSources} />
          ) : (
            // min-h-[380px] keeps the normal Deal Terms view approximately
            // the same height as the Source Intake view (tab bar ~50px +
            // 340px cards = ~390px total), reducing the jump on toggle.
            <div className="min-h-[380px] space-y-5">
              <DealTermsContent
                deal={deal}
                parsedTerms={parsedTerms}
                bonuses={bonuses}
                dismissedFlagIds={dismissedFlagIds}
                onExpandAiAnalysis={() => setIsAiAnalysisOpen(true)}
              />
            </div>
          )}
        </CardContent>
      </Card>

      {/* Module 2: AI Analysis modal — fixed overlay, sibling to the Card */}
      {isAiAnalysisOpen && parsedTerms && (
        <AiAnalysisModal
          parsedTerms={parsedTerms}
          dealSources={dealSources}
          grossSoFar={grossSoFar}
          netSoFar={netSoFar}
          totalTickets={totalTickets}
          dismissedFlagIds={dismissedFlagIds}
          onDismissFlag={dismissFlag}
          onClose={() => setIsAiAnalysisOpen(false)}
        />
      )}
    </>
  );
}

// ─── Deal terms view ──────────────────────────────────────────────────────────

function DealTermsContent({
  deal,
  parsedTerms,
  bonuses,
  dismissedFlagIds,
  onExpandAiAnalysis,
}: {
  deal: Deal | null;
  parsedTerms: ParsedDealTerms | null;
  bonuses: Bonus[];
  dismissedFlagIds: Set<string>;
  onExpandAiAnalysis: () => void;
}) {
  if (!deal) {
    return (
      <div className="text-[13px] text-ink-400">No deal entered yet.</div>
    );
  }

  return (
    <>
      {/* Structured fields grid — official deal record */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        <DealField
          label="Guarantee"
          value={deal.guaranteeAmount != null ? formatMoney(deal.guaranteeAmount) : "—"}
        />
        <DealField
          label="Percentage"
          value={
            deal.percentage != null
              ? `${(deal.percentage * 100).toFixed(0)}%${deal.percentageBasis ? ` of ${deal.percentageBasis}` : ""}`
              : "—"
          }
        />
        <DealField
          label="Expense cap"
          value={deal.expenseCap != null ? formatMoney(deal.expenseCap) : "—"}
        />
        <DealField
          label="Hospitality cap"
          value={deal.hospitalityCap != null ? formatMoney(deal.hospitalityCap) : "—"}
        />
      </div>

      {/* Legacy bonuses block — from bonuses_json, preserved for reference */}
      {bonuses.length > 0 && (
        <div className="rounded-lg ring-1 ring-brand-200/50 bg-brand-50/20 p-4">
          <div className="flex items-center gap-1.5 mb-2.5">
            <TrendingUp className="h-3.5 w-3.5 text-brand-700" />
            <div className="eyebrow text-[10px] text-brand-800">
              Bonuses & escalators (structured)
            </div>
          </div>
          <ul className="space-y-2">
            {bonuses.map((b, i) => (
              <li key={i} className="text-[12.5px] text-ink-800 flex items-start gap-2">
                <BonusBadge type={b.type} />
                <span className="leading-relaxed">{b.label}</span>
              </li>
            ))}
          </ul>
          <div className="text-[11px] text-ink-400 mt-3 leading-snug">
            Stored in{" "}
            <code className="font-mono text-[10px] bg-white/80 px-1 py-0.5 rounded ring-1 ring-ink-200/40">
              bonuses_json
            </code>
            . The in-app tool only reads structured bonuses — anything in the
            prose below is invisible to it.
          </div>
        </div>
      )}

      {/* Module 2: AI deal analysis — folded compact card */}
      {parsedTerms && (
        <AiAnalysisFolded
          parsedTerms={parsedTerms}
          dismissedFlagIds={dismissedFlagIds}
          onExpand={onExpandAiAnalysis}
        />
      )}
    </>
  );
}

// ─── Module 2: shared helpers ─────────────────────────────────────────────────

/**
 * Three-tier provenance for a ParsedDealTerms object.
 *   "llm"             — produced by the LLM import pipeline (generatedBy starts with "llm")
 *   "db-adapter"      — stored in parsed_deal_terms but adapter-derived (no LLM generatedBy)
 *   "legacy-fallback" — runtime adapter output; no stored row (id starts with "legacy:")
 *
 * Used to set labels, subtitles, and fallback notices throughout Module 2.
 */
type ParsedTermsProvenance = "llm" | "db-adapter" | "legacy-fallback";

function getParsedTermsProvenance(pt: ParsedDealTerms): ParsedTermsProvenance {
  if (pt.generatedBy?.startsWith("llm")) return "llm";
  if (!pt.id.startsWith("legacy:")) return "db-adapter";
  return "legacy-fallback";
}

/**
 * Synthesises a one-line deal summary from structured ParsedDealTerms fields.
 * Used only when parsedTerms.dealSummary is absent or empty — the LLM and
 * adapter almost always populate it, so this is a defensive fallback only.
 */
export function synthesizeDealSummary(pt: ParsedDealTerms): string {
  const bd = pt.baseDeal;
  const fmt = (n: number) => `$${n.toLocaleString("en-US")}`;
  const pct = (n: number) => `${(n * 100).toFixed(0)}%`;
  const parts: string[] = [];

  switch (bd.dealType) {
    case "flat":
      parts.push(`Flat guarantee of ${fmt(bd.guaranteeAmount)}`);
      break;
    case "percentage_of_gross":
      parts.push(`${pct(bd.percentage)} of gross box office`);
      break;
    case "percentage_of_net":
      parts.push(`${pct(bd.percentage)} of net`);
      if (bd.expenseCap != null) parts.push(`expense cap ${fmt(bd.expenseCap)}`);
      if (bd.hospitalityCap != null) parts.push(`hospitality cap ${fmt(bd.hospitalityCap)}`);
      break;
    case "vs": {
      const u = bd.upside;
      parts.push(`${fmt(bd.guaranteeAmount)} vs`);
      if (u.type === "percentage_of_net") parts.push(`${pct(u.percentage)} of net`);
      else if (u.type === "percentage_of_gross") parts.push(`${pct(u.percentage)} of gross`);
      else if (u.type === "tiered_percentage_of_net") parts.push("tiered % of net");
      else if (u.type === "tiered_percentage_of_gross") parts.push("tiered % of gross");
      else if (u.type === "walkout_pot") parts.push("walkout pot");
      break;
    }
    case "door":
      parts.push("Door deal");
      if (bd.expenseCap != null) parts.push(`expense cap ${fmt(bd.expenseCap)}`);
      if (bd.hospitalityCap != null) parts.push(`hospitality cap ${fmt(bd.hospitalityCap)}`);
      break;
  }

  if (pt.bonusRules.length > 0)
    parts.push(`with ${pt.bonusRules.length} bonus rule${pt.bonusRules.length > 1 ? "s" : ""}`);
  if (pt.recoupRules.length > 0)
    parts.push(`${pt.recoupRules.length} recoup deduction${pt.recoupRules.length > 1 ? "s" : ""}`);
  if (pt.formulaAdjustments.length > 0)
    parts.push(`formula adjustments present`);

  return parts.length > 0 ? parts.join(", ") + "." : `${bd.dealType} deal.`;
}

// ─── Module 2: AI Deal Analysis — folded (inline compact card) ────────────────

function AiAnalysisFolded({
  parsedTerms,
  dismissedFlagIds,
  onExpand,
}: {
  parsedTerms: ParsedDealTerms;
  dismissedFlagIds: Set<string>;
  onExpand: () => void;
}) {
  const { dealSummary, ambiguityFlags, bonusRules, formulaAdjustments, recoupRules } =
    parsedTerms;

  const provenance = getParsedTermsProvenance(parsedTerms);

  // Prefer stored dealSummary; synthesise from structured fields if absent.
  const effectiveSummary = dealSummary?.trim() || synthesizeDealSummary(parsedTerms);

  const hasContent =
    !!effectiveSummary ||
    bonusRules.length > 0 ||
    formulaAdjustments.length > 0 ||
    recoupRules.length > 0 ||
    ambiguityFlags.length > 0;

  if (!hasContent) return null;

  // Only surface flags backed by at least one real intake-source document.
  // Flags whose only evidence is a legacy_deal: or synthetic: sourceRef are
  // structural inferences — Module 3 surfaces those via assumption prompts instead.
  const moduleFlags = ambiguityFlags.filter(
    (f) =>
      f.sourceRefs.length > 0 &&
      f.sourceRefs.some(
        (r) =>
          !r.sourceId.startsWith("legacy_deal:") && !r.sourceId.startsWith("synthetic:"),
      ),
  );
  const openFlags = moduleFlags.filter((f) => !dismissedFlagIds.has(f.id));

  return (
    <div className="pt-2 border-t border-ink-100/60">
      <div className="rounded-lg ring-1 ring-ink-200/50 bg-canvas-soft p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex-1 min-w-0 space-y-1.5">
            <div className="eyebrow text-[10px] text-ink-400">
              {provenance === "llm"
                ? "AI deal analysis"
                : provenance === "db-adapter"
                  ? "Deal interpretation"
                  : "Deal interpretation — adapter fallback"}
            </div>

            <p className="text-[12px] text-ink-600 leading-relaxed line-clamp-2">
              <span className="font-medium text-ink-700">
                {provenance === "legacy-fallback" ? "Deal notes (legacy): " : "Deal summary: "}
              </span>
              {effectiveSummary}
            </p>

            {openFlags.length > 0 && (
              <p className="text-[12px] text-ink-600 leading-snug line-clamp-1">
                <span className="font-medium text-ink-700">Ambiguity flags: </span>
                {openFlags.map((f) => f.title).join(" · ")}
              </p>
            )}

            {openFlags.length === 0 && moduleFlags.length > 0 && (
              <p className="text-[12px] text-ink-400">
                All flags dismissed for this session.
              </p>
            )}
          </div>

          <button
            onClick={onExpand}
            title="Expand AI deal analysis"
            className="shrink-0 p-1.5 rounded-md text-ink-400 hover:text-ink-900 hover:bg-ink-100/60 transition-colors"
          >
            <Maximize2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Module 2: AI Deal Analysis — expanded modal ──────────────────────────────

function AiAnalysisModal({
  parsedTerms,
  dealSources,
  grossSoFar,
  netSoFar,
  totalTickets,
  dismissedFlagIds,
  onDismissFlag,
  onClose,
}: {
  parsedTerms: ParsedDealTerms;
  dealSources: SourceItem[];
  grossSoFar: number;
  netSoFar: number;
  totalTickets: number;
  dismissedFlagIds: Set<string>;
  onDismissFlag: (id: string) => void;
  onClose: () => void;
}) {
  const {
    dealSummary,
    baseDeal,
    bonusRules,
    formulaAdjustments,
    recoupRules,
    ambiguityFlags,
  } = parsedTerms;

  const provenance = getParsedTermsProvenance(parsedTerms);

  // Prefer stored dealSummary; synthesise from structured fields if absent.
  const effectiveSummary = dealSummary?.trim() || synthesizeDealSummary(parsedTerms);

  // Only surface flags backed by at least one real intake-source document.
  // Flags whose only evidence is a legacy_deal: or synthetic: sourceRef are
  // structural inferences — Module 3 surfaces those via assumption prompts instead.
  const moduleFlags = ambiguityFlags.filter(
    (f) =>
      f.sourceRefs.length > 0 &&
      f.sourceRefs.some(
        (r) =>
          !r.sourceId.startsWith("legacy_deal:") && !r.sourceId.startsWith("synthetic:"),
      ),
  );
  const visibleFlags = moduleFlags.filter((f) => !dismissedFlagIds.has(f.id));
  const dismissedCount = moduleFlags.length - visibleFlags.length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
      {/* Backdrop — click to close */}
      <div
        className="absolute inset-0 bg-ink-900/50 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Modal panel */}
      <div className="relative z-10 w-full max-w-2xl max-h-[85vh] flex flex-col bg-white rounded-xl shadow-2xl ring-1 ring-ink-200/60 overflow-hidden">

        {/* Header */}
        <div className="flex items-start justify-between px-6 py-4 border-b border-ink-100/80 shrink-0">
          <div>
            <h2 className="text-[14px] font-semibold text-ink-900">
              {provenance === "llm" ? "AI deal analysis" : "Deal interpretation"}
            </h2>
            <p className="text-[11px] text-ink-400 mt-0.5">
              {provenance === "llm"
                ? "Read-only working model · does not overwrite the official deal record or settlement math"
                : provenance === "db-adapter"
                  ? "Adapter-derived · run the LLM pipeline to generate evidence-backed parsed terms"
                  : "Legacy fallback · derived from structured deal fields only · no stored parsed terms"}
            </p>
          </div>
          <button
            onClick={onClose}
            className="shrink-0 p-1.5 rounded-md text-ink-400 hover:text-ink-900 hover:bg-ink-100/60 transition-colors mt-0.5"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable body */}
        <div className="overflow-y-auto flex-1 px-6 py-5 space-y-6">

          {/* ── A. Interpreted deal terms ── */}
          <section>
            <SectionLabel>A · Interpreted deal terms</SectionLabel>

            {/* Section A content — indented relative to title */}
            <div className="pl-3 space-y-4">

              {/* Deal summary — plain text, no background box */}
              {effectiveSummary && (
                <>
                  {provenance === "legacy-fallback" && (
                    <div className="text-[10px] text-ink-400 uppercase tracking-wide mb-1">
                      Deal notes (legacy adapter fallback)
                    </div>
                  )}
                  <p className="text-[13px] text-ink-700 leading-relaxed">
                    {effectiveSummary}
                  </p>
                </>
              )}

              {/* Parsed metrics grid */}
              <BaseDealFields baseDeal={baseDeal} />

              {/* Parsed bonus rules */}
              {bonusRules.length > 0 && (
                <div>
                  <div className="eyebrow text-[9px] text-ink-400 mb-2">
                    Parsed bonuses ({bonusRules.length})
                  </div>
                  <ul className="divide-y divide-ink-100/80">
                    {bonusRules.map((rule, i) => (
                      <BonusRuleRow
                        key={i}
                        rule={rule}
                        grossSoFar={grossSoFar}
                        netSoFar={netSoFar}
                        totalTickets={totalTickets}
                      />
                    ))}
                  </ul>
                </div>
              )}

              {/* Parsed recoup / deduction rules */}
              {recoupRules.length > 0 && (
                <div>
                  <div className="eyebrow text-[9px] text-ink-400 mb-2">
                    Parsed recoups / deductions ({recoupRules.length})
                  </div>
                  <ul className="divide-y divide-ink-100/80">
                    {recoupRules.map((rule, i) => (
                      <RecoupRow key={i} rule={rule} />
                    ))}
                  </ul>
                </div>
              )}

              {/* Formula adjustments — subordinate notice */}
              {formulaAdjustments.length > 0 && (
                <div className="flex items-start gap-2 rounded-md border border-amber-200/60 bg-amber-50/50 px-3 py-2">
                  <AlertTriangle className="h-3 w-3 text-amber-600 mt-0.5 shrink-0" />
                  <p className="text-[11px] text-amber-800">
                    {formulaAdjustments.length} formula adjustment
                    {formulaAdjustments.length === 1 ? "" : "s"} detected — not
                    yet applied to settlement math.
                  </p>
                </div>
              )}
            </div>
          </section>

          {/* ── B. Ambiguity & settlement risk flags ── */}
          {moduleFlags.length > 0 && (
            <section>
              <SectionLabel>
                B · Ambiguity & settlement risk flags
                {dismissedCount > 0 && (
                  <span className="ml-2 text-ink-300 normal-case font-normal text-[10px]">
                    ({dismissedCount} dismissed this session)
                  </span>
                )}
              </SectionLabel>

              {/* Section B content — same indentation as Section A content */}
              <div className="pl-3 space-y-3">
                <p className="text-[11px] text-ink-400">
                  These flags do not change settlement math. Dismiss to
                  acknowledge for this session.
                </p>

                {visibleFlags.length === 0 ? (
                  <p className="text-[12px] text-ink-400">
                    All flags dismissed for this session.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {visibleFlags.map((flag) => (
                      <DismissibleFlagRow
                        key={flag.id}
                        flag={flag}
                        dealSources={dealSources}
                        onDismiss={() => onDismissFlag(flag.id)}
                      />
                    ))}
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Parsed base deal fields ──────────────────────────────────────────────────

export function BaseDealFields({ baseDeal }: { baseDeal: BaseDeal }) {
  type Row = { label: string; value: string };
  const rows: Row[] = [];

  const dealTypeLabel: Record<string, string> = {
    flat: "Flat guarantee",
    percentage_of_gross: "% of gross",
    percentage_of_net: "% of net",
    vs: "Guarantee vs %",
    door: "Door deal",
  };

  rows.push({
    label: "Deal type",
    value: dealTypeLabel[baseDeal.dealType] ?? baseDeal.dealType,
  });

  if (baseDeal.dealType === "flat") {
    rows.push({ label: "Guarantee", value: formatMoney(baseDeal.guaranteeAmount) });
  } else if (baseDeal.dealType === "percentage_of_gross") {
    rows.push({
      label: "Percentage",
      value: `${(baseDeal.percentage * 100).toFixed(0)}% of gross`,
    });
  } else if (baseDeal.dealType === "percentage_of_net") {
    rows.push({
      label: "Percentage",
      value: `${(baseDeal.percentage * 100).toFixed(0)}% of net`,
    });
    if (baseDeal.expenseCap != null)
      rows.push({ label: "Expense cap", value: formatMoney(baseDeal.expenseCap) });
    if (baseDeal.hospitalityCap != null)
      rows.push({ label: "Hospitality cap", value: formatMoney(baseDeal.hospitalityCap) });
  } else if (baseDeal.dealType === "vs") {
    rows.push({ label: "Guarantee", value: formatMoney(baseDeal.guaranteeAmount) });
    const u = baseDeal.upside;
    if (u.type === "percentage_of_net") {
      rows.push({ label: "Upside", value: `${(u.percentage * 100).toFixed(0)}% of net` });
      if (u.expenseCap != null)
        rows.push({ label: "Expense cap", value: formatMoney(u.expenseCap) });
      if (u.hospitalityCap != null)
        rows.push({ label: "Hospitality cap", value: formatMoney(u.hospitalityCap) });
    } else if (u.type === "percentage_of_gross") {
      rows.push({ label: "Upside", value: `${(u.percentage * 100).toFixed(0)}% of gross` });
    } else if (u.type === "tiered_percentage_of_net") {
      rows.push({
        label: "Upside",
        value: `Tiered % of net (${u.tiers.length} tier${u.tiers.length === 1 ? "" : "s"})`,
      });
    } else if (u.type === "tiered_percentage_of_gross") {
      rows.push({
        label: "Upside",
        value: `Tiered % of gross (${u.tiers.length} tier${u.tiers.length === 1 ? "" : "s"})`,
      });
    } else if (u.type === "walkout_pot") {
      rows.push({
        label: "Upside",
        value: `Walkout pot — ${(u.artistShareAboveBreakeven * 100).toFixed(0)}% above breakeven`,
      });
    }
  } else if (baseDeal.dealType === "door") {
    if (baseDeal.expenseCap != null)
      rows.push({ label: "Expense cap", value: formatMoney(baseDeal.expenseCap) });
    if (baseDeal.hospitalityCap != null)
      rows.push({ label: "Hospitality cap", value: formatMoney(baseDeal.hospitalityCap) });
  }

  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3">
      {rows.map((r) => (
        <div key={r.label}>
          <div className="eyebrow text-[9px] text-ink-400 mb-0.5">{r.label}</div>
          <div className="text-[12.5px] font-mono tabular text-ink-900">{r.value}</div>
        </div>
      ))}
    </div>
  );
}

// ─── Bonus rule row with earned / not-earned status ───────────────────────────

function evaluateBonusEarned(
  rule: BonusRule,
  grossSoFar: number,
  netSoFar: number,
  totalTickets: number,
): boolean | null {
  switch (rule.type) {
    case "gross_threshold_bonus":
      return grossSoFar >= rule.thresholdGross;
    case "net_threshold_bonus":
      return netSoFar >= rule.thresholdNet;
    case "attendance_threshold_bonus":
      return totalTickets >= rule.thresholdTickets;
    case "sellout_bonus":
    case "capacity_threshold_bonus":
      // Cannot determine without venue capacity data
      return null;
  }
}

export function BonusRuleRow({
  rule,
  grossSoFar,
  netSoFar,
  totalTickets,
}: {
  rule: BonusRule;
  grossSoFar: number;
  netSoFar: number;
  totalTickets: number;
}) {
  const earned = evaluateBonusEarned(rule, grossSoFar, netSoFar, totalTickets);

  const rowCls =
    earned === true
      ? "bg-emerald-50/40"
      : "bg-transparent";

  const labelCls =
    earned === true ? "text-emerald-900" : "text-ink-600";

  const amountCls =
    earned === true ? "text-emerald-700" : "text-ink-400";

  const statusText =
    earned === true ? "Earned" : earned === false ? "Not earned" : "Unknown";
  const statusCls =
    earned === true
      ? "text-emerald-700 font-semibold"
      : earned === false
        ? "text-ink-400"
        : "text-ink-300";

  return (
    <li className={`flex items-center justify-between gap-4 py-2.5 px-1 ${rowCls}`}>
      <span className={`text-[12.5px] leading-snug ${labelCls}`}>
        {rule.label}
        <span className={`ml-2 text-[12px] font-mono tabular ${amountCls}`}>
          {formatMoney(rule.amount)}
        </span>
      </span>
      <span className={`shrink-0 text-[11px] ${statusCls}`}>
        {statusText}
      </span>
    </li>
  );
}

// ─── Recoup row ───────────────────────────────────────────────────────────────

export function RecoupRow({ rule }: { rule: RecoupRule }) {
  return (
    <li className="flex items-center justify-between gap-4 py-2.5 px-1">
      <span className="text-[12.5px] text-ink-700 leading-snug">
        {rule.label}
        {rule.amount != null && (
          <span className="ml-2 text-[12px] font-mono tabular text-ink-400">
            {formatMoney(rule.amount)}
          </span>
        )}
      </span>
      <RecoupTreatmentBadge treatment={rule.treatment} />
    </li>
  );
}

// ─── Dismissible ambiguity flag row ───────────────────────────────────────────
// Source-tag labels use buildSourceLabel imported from source-intake.tsx so
// Module 1 headers and Module 2 evidence tags always stay in sync.

function DismissibleFlagRow({
  flag,
  dealSources,
  onDismiss,
}: {
  flag: AmbiguityFlag;
  dealSources: SourceItem[];
  onDismiss: () => void;
}) {
  const containerCls: Record<AmbiguitySeverity, string> = {
    high: "border-rose-200/60 bg-rose-50/40",
    medium: "border-amber-200/60 bg-amber-50/40",
    low: "border-sky-200/60 bg-sky-50/40",
  };

  // Resolve synthetic "legacy_deal:<dealId>" refs to the show's internal note
  // source so that flags derived from deal notes (e.g. tier_basis_unclear)
  // display "Note 1" instead of a blank tag.  Real DealSource IDs pass through.
  const resolveSourceId = (sid: string): string => {
    if (!sid.startsWith("legacy_deal:")) return sid;
    const noteSource = dealSources.find(
      (s) =>
        s.sourceType === "internal_note" ||
        s.sourceType === "agent_note" ||
        s.sourceType === "venue_note",
    );
    return noteSource?.id ?? sid;
  };

  // Deduplicate source refs by resolved sourceId before rendering tags
  const uniqueSourceIds = Array.from(
    new Set(flag.sourceRefs.map((r) => resolveSourceId(r.sourceId))),
  );

  return (
    <div className={`rounded border px-3 py-2.5 flex items-start gap-3 ${containerCls[flag.severity]}`}>
      <div className="flex-1 min-w-0">
        <p className="text-[12px] font-medium text-ink-900 mb-0.5">
          {flag.title}
        </p>
        <p className="text-[11.5px] text-ink-500 leading-snug">{flag.evidence}</p>

        {/* Source / evidence tags */}
        {uniqueSourceIds.length > 0 && (
          <div className="flex flex-wrap gap-1 mt-2">
            {uniqueSourceIds.map((sourceId) => {
              const tag = buildSourceLabel(sourceId, dealSources);
              if (!tag) return null;
              return (
                <span
                  key={sourceId}
                  className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-ink-100/80 text-ink-500"
                >
                  {tag}
                </span>
              );
            })}
          </div>
        )}
      </div>
      <button
        onClick={onDismiss}
        title="Dismiss for this session"
        className="shrink-0 p-1 rounded text-ink-300 hover:text-ink-600 hover:bg-white/60 transition-colors mt-0.5"
      >
        <X className="h-3 w-3" />
      </button>
    </div>
  );
}

// ─── Small shared helpers ─────────────────────────────────────────────────────

/** One-line field display used in the official deal terms grid. */
function DealField({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="eyebrow text-[10px] text-ink-500 mb-1">{label}</div>
      <div className="text-[13px] font-mono tabular text-ink-900">{value}</div>
    </div>
  );
}

/** Section eyebrow label inside the modal. */
export function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="eyebrow text-[10px] text-ink-400 mb-3">{children}</div>
  );
}

export function RecoupTreatmentBadge({
  treatment,
}: {
  treatment: RecoupRule["treatment"];
}) {
  const styles: Record<RecoupRule["treatment"], string> = {
    unclear: "bg-rose-50 text-rose-700 ring-rose-200/60",
    deduct_full: "bg-rose-50 text-rose-700 ring-rose-200/60",
    inside_expense_cap: "bg-amber-50 text-amber-700 ring-amber-200/60",
    inside_hospitality_cap: "bg-amber-50 text-amber-700 ring-amber-200/60",
    exclude: "bg-brand-50 text-brand-700 ring-brand-200/60",
  };
  const labels: Record<RecoupRule["treatment"], string> = {
    unclear: "unclear",
    deduct_full: "deduct",
    inside_expense_cap: "in exp cap",
    inside_hospitality_cap: "in hosp cap",
    exclude: "excluded",
  };
  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-medium uppercase tracking-wide ring-1 ${styles[treatment]}`}
    >
      {labels[treatment]}
    </span>
  );
}

function BonusBadge({ type }: { type: Bonus["type"] }) {
  const labels: Record<Bonus["type"], string> = {
    gross_threshold: "gross",
    sellout: "sellout",
    attendance_threshold: "attend",
    tier_ratchet: "ratchet",
  };
  return (
    <span className="inline-flex shrink-0 items-center px-1.5 py-px rounded text-[9px] font-mono uppercase tracking-wider bg-white ring-1 ring-brand-200/50 text-brand-800">
      {labels[type]}
    </span>
  );
}
