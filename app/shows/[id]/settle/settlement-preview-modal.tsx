"use client";

/**
 * Module 4 — Settlement Preview Modal
 *
 * Read-only shareable preview of the current settlement worksheet.
 * Matches the AiAnalysisModal overlay pattern from deal-terms-card.tsx.
 *
 * Sections:
 *   A. Total to Artist — big number, artist name, show date, status
 *   B. Interpreted Deal Terms — summary, BaseDealFields, bonuses, recoups
 *   C. Settlement Worksheet — all WorksheetLineRows + FormulaSection
 *   D. Expenses — per-line breakdown with absorbed/approved tags, totals
 *
 * Share button: exports the preview card div as a PNG via html-to-image.
 * No new calculation source of truth — result is passed from WorksheetCard.
 */

import { useRef, useState } from "react";
import { X, Share2, AlertTriangle } from "lucide-react";
import type { ParsedDealTerms } from "@/lib/settlement/types";
import type { ExtendedCalcResult } from "@/lib/settlement/calculator";
import type { Expense } from "@/db/schema";
import { formatMoney, formatShowDateFull } from "@/lib/format";
import {
  BaseDealFields,
  BonusRuleRow,
  RecoupRow,
  synthesizeDealSummary,
  SectionLabel,
} from "../deal-terms-card";
import { WorksheetLineRow, FormulaSection } from "./worksheet";

// ─── Expense category labels ──────────────────────────────────────────────────

const EXPENSE_CATEGORY_LABELS: Record<string, string> = {
  production: "Production",
  sound: "Sound",
  lights: "Lights",
  hospitality: "Hospitality",
  marketing: "Marketing",
  backline: "Backline",
  security: "Security",
  other: "Other",
};

// ─── Settlement status labels ─────────────────────────────────────────────────

const STATUS_LABELS: Record<string, string> = {
  draft: "Draft",
  submitted: "Submitted",
  in_review: "In Review",
  signed: "Signed",
  disputed: "Disputed",
  revised: "Revised",
  finalized: "Finalized",
  paid: "Paid",
  voided: "Voided",
};

// ─── Main component ───────────────────────────────────────────────────────────

export function SettlementPreviewModal({
  parsedTerms,
  result,
  expenses,
  artistName,
  showDate,
  settlementStatus,
  totalTickets,
  onClose,
}: {
  parsedTerms: ParsedDealTerms;
  result: ExtendedCalcResult;
  expenses: Expense[];
  artistName: string;
  showDate: string;
  settlementStatus: string | null;
  totalTickets: number;
  onClose: () => void;
}) {
  const previewRef = useRef<HTMLDivElement>(null);
  const [shareError, setShareError] = useState(false);
  const [isExporting, setIsExporting] = useState(false);

  // ── Share / export ────────────────────────────────────────────────────────

  async function handleShare() {
    if (!previewRef.current) return;
    try {
      setShareError(false);
      setIsExporting(true);
      const { toPng } = await import("html-to-image");
      const slug = artistName.toLowerCase().replace(/\s+/g, "-");
      const dataUrl = await toPng(previewRef.current, {
        quality: 0.95,
        pixelRatio: 2,
      });
      const link = document.createElement("a");
      link.download = `settlement-preview-${slug}-${showDate}.png`;
      link.href = dataUrl;
      link.click();
    } catch (e) {
      console.error("Settlement preview export failed:", e);
      setShareError(true);
    } finally {
      setIsExporting(false);
    }
  }

  // ── Derived values ────────────────────────────────────────────────────────

  const { baseDeal, bonusRules, recoupRules, dealSummary } = parsedTerms;
  const effectiveSummary = dealSummary?.trim() || synthesizeDealSummary(parsedTerms);

  const passedExpenses = expenses.filter((e) => !e.absorbedByVenue);
  const absorbedExpenses = expenses.filter((e) => e.absorbedByVenue);
  const passedTotal = passedExpenses.reduce((s, e) => s + e.amount, 0);
  const absorbedTotal = absorbedExpenses.reduce((s, e) => s + e.amount, 0);

  // ── Render ────────────────────────────────────────────────────────────────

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
              Settlement Preview
            </h2>
            <p className="text-[11px] text-ink-400 mt-0.5">
              Read-only · does not update official record
            </p>
          </div>
          <div className="flex items-center gap-2 mt-0.5">
            <button
              onClick={handleShare}
              disabled={isExporting}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[11.5px] font-medium bg-ink-900 text-white hover:bg-ink-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Share2 className="h-3.5 w-3.5" />
              {isExporting ? "Exporting…" : "Share"}
            </button>
            <button
              onClick={onClose}
              className="shrink-0 p-1.5 rounded-md text-ink-400 hover:text-ink-900 hover:bg-ink-100/60 transition-colors"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Export error notice — shown inline below header, non-blocking */}
        {shareError && (
          <div className="flex items-center gap-2 px-6 py-2 bg-rose-50 border-b border-rose-100/80 shrink-0">
            <AlertTriangle className="h-3.5 w-3.5 text-rose-600 shrink-0" />
            <span className="text-[11.5px] text-rose-800">
              Export failed — try again or take a screenshot.
            </span>
          </div>
        )}

        {/* Scrollable body */}
        <div className="overflow-y-auto flex-1">

          {/* Preview capture target — ref goes here, not on the scroll container */}
          <div ref={previewRef} className="px-6 py-5 space-y-6 bg-white">

            {/* ── A · Total to Artist ── */}
            <section>
              <SectionLabel>A · Total to artist</SectionLabel>
              <div className="text-center py-8 rounded-lg bg-canvas-soft ring-1 ring-ink-200/40">
                <div className="eyebrow text-[10px] text-ink-400 mb-3">
                  Total to artist
                </div>
                <div
                  className="text-[52px] font-mono tabular font-bold text-ink-900 leading-none"
                  style={{ letterSpacing: "-0.03em" }}
                >
                  {formatMoney(result.totalToArtist)}
                </div>
                <div className="text-[13px] font-medium text-ink-700 mt-4">
                  {artistName}
                </div>
                <div className="text-[12px] text-ink-400 mt-0.5">
                  {formatShowDateFull(showDate)}
                </div>
                {settlementStatus && (
                  <div className="mt-3">
                    <span className="inline-flex items-center px-2 py-0.5 rounded text-[10.5px] font-medium bg-white ring-1 ring-ink-200/60 text-ink-600">
                      {STATUS_LABELS[settlementStatus] ?? settlementStatus}
                    </span>
                  </div>
                )}
              </div>
            </section>

            {/* ── B · Interpreted deal terms ── */}
            <section>
              <SectionLabel>B · Interpreted deal terms</SectionLabel>
              <div className="space-y-4">
                {effectiveSummary && (
                  <p className="text-[12.5px] text-ink-600 leading-relaxed">
                    {effectiveSummary}
                  </p>
                )}

                <BaseDealFields baseDeal={baseDeal} />

                {bonusRules.length > 0 && (
                  <div>
                    <div className="eyebrow text-[9px] text-ink-400 mb-2">
                      Parsed bonuses ({bonusRules.length})
                    </div>
                    <ul className="divide-y divide-ink-100/80 rounded-lg ring-1 ring-ink-200/40 overflow-hidden">
                      {bonusRules.map((rule, i) => (
                        <BonusRuleRow
                          key={i}
                          rule={rule}
                          grossSoFar={result.grossBoxOffice}
                          netSoFar={result.netBoxOffice}
                          totalTickets={totalTickets}
                        />
                      ))}
                    </ul>
                  </div>
                )}

                {recoupRules.length > 0 && (
                  <div>
                    <div className="eyebrow text-[9px] text-ink-400 mb-2">
                      Parsed recoups ({recoupRules.length})
                    </div>
                    <ul className="divide-y divide-ink-100/80 rounded-lg ring-1 ring-ink-200/40 overflow-hidden">
                      {recoupRules.map((rule, i) => (
                        <RecoupRow key={i} rule={rule} />
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </section>

            {/* ── C · Settlement worksheet ── */}
            <section>
              <SectionLabel>C · Settlement worksheet</SectionLabel>
              <div className="rounded-lg ring-1 ring-ink-200/60 overflow-hidden">
                <div className="divide-y divide-ink-100/60 px-4 pt-1 pb-3">
                  {result.worksheetLines.map((line) => (
                    <WorksheetLineRow key={line.id} line={line} />
                  ))}
                </div>
              </div>
              {result.finalFormula && (
                <div className="mt-3">
                  <FormulaSection
                    formula={result.finalFormula}
                    warnings={result.warnings}
                  />
                </div>
              )}
            </section>

            {/* ── D · Expenses ── */}
            {expenses.length > 0 && (
              <section>
                <SectionLabel>D · Expenses</SectionLabel>
                <div className="rounded-lg ring-1 ring-ink-200/60 overflow-hidden">
                  <div className="divide-y divide-ink-100/60">
                    {expenses.map((e) => (
                      <div
                        key={e.id}
                        className="px-4 py-2.5 flex items-center justify-between gap-3"
                      >
                        <div className="flex-1 min-w-0">
                          <div className="text-[12.5px] text-ink-800 truncate">
                            {e.description ??
                              EXPENSE_CATEGORY_LABELS[e.category] ??
                              e.category}
                          </div>
                          <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                            <span className="text-[10px] text-ink-400">
                              {EXPENSE_CATEGORY_LABELS[e.category] ?? e.category}
                            </span>
                            {e.absorbedByVenue && (
                              <span className="text-[9px] font-medium text-sky-700 bg-sky-50 px-1 py-0.5 rounded ring-1 ring-sky-200/50">
                                Absorbed
                              </span>
                            )}
                            {!e.approved && (
                              <span className="text-[9px] font-medium text-amber-700 bg-amber-50 px-1 py-0.5 rounded ring-1 ring-amber-200/50">
                                Pending
                              </span>
                            )}
                          </div>
                        </div>
                        <span
                          className={`text-[12.5px] font-mono tabular shrink-0 ${
                            e.absorbedByVenue
                              ? "text-ink-300 line-through"
                              : "text-ink-900"
                          }`}
                        >
                          {formatMoney(e.amount)}
                        </span>
                      </div>
                    ))}
                  </div>

                  {/* Totals footer */}
                  <div className="px-4 py-3 bg-canvas-soft border-t border-ink-100/80 space-y-1.5">
                    <div className="flex items-center justify-between text-[11.5px]">
                      <span className="text-ink-500">Passed through</span>
                      <span className="font-mono tabular font-medium text-ink-800">
                        {formatMoney(passedTotal)}
                      </span>
                    </div>
                    {absorbedTotal > 0 && (
                      <div className="flex items-center justify-between text-[11.5px]">
                        <span className="text-ink-400">Absorbed by venue</span>
                        <span className="font-mono tabular text-ink-400">
                          {formatMoney(absorbedTotal)}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </section>
            )}

          </div>
        </div>
      </div>
    </div>
  );
}
