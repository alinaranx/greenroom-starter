"use client";

/**
 * Module 1 — Source Intake
 *
 * Exports:
 *   SourceItem              — plain serializable type (no Drizzle imports)
 *   isNoteSourceType        — shared helper used by Module 2 evidence tags
 *   buildSourceLabel        — shared helper used by Module 2 evidence tags
 *   SourceIntakeContent     — tab switcher + source cards, no outer Card wrapper
 *
 * Tab order: Notes (internal_note | agent_note | venue_note)
 *            Email
 *            PDF
 *            Other
 *
 * If only one tab group exists the tab bar is hidden.
 *
 * Height behaviour:
 *   The tab bar is rendered OUTSIDE the scrollable area so it stays visible.
 *   The source cards area has a fixed h-[340px] scroll container; switching
 *   tabs never changes the outer height.  DealTermsCard removes its own wrapper
 *   and relies on this internal sizing.
 */

import { useState } from "react";
import { FileText, Mail, File } from "lucide-react";

// ─── Plain serializable shape ─────────────────────────────────────────────────
// No Drizzle / server imports allowed in a client component.

export type SourceItem = {
  id: string;
  sourceType: string;
  title: string | null;
  rawText: string;
  sourceDate: string | null;
  createdAt: string;
};

// ─── Shared label helpers (also used by Module 2 evidence tags) ───────────────

/** Returns true for any note-family source type (mirrors source tab grouping). */
export function isNoteSourceType(t: string): boolean {
  return ["internal_note", "agent_note", "venue_note"].includes(t);
}

/**
 * Maps a sourceId + the full dealSources list to a short user-facing label
 * matching the Source Intake tab grouping:
 *   email            → "Email 1", "Email 2", …
 *   internal/agent/
 *   venue note       → "Note 1",  "Note 2",  …
 *   pdf              → "PDF 1",   "PDF 2",   …
 *   other            → "Other 1", "Other 2", …
 *
 * Returns null when the sourceId is not found in allSources.
 * Used by both the Source Intake headers (Module 1) and the Module 2
 * ambiguity/risk evidence tags so the labels are always consistent.
 */
export function buildSourceLabel(
  sourceId: string,
  allSources: SourceItem[],
): string | null {
  const source = allSources.find((s) => s.id === sourceId);
  if (!source) return null;

  const prefix = isNoteSourceType(source.sourceType)
    ? "Note"
    : source.sourceType === "email"
      ? "Email"
      : source.sourceType === "pdf"
        ? "PDF"
        : "Other";

  // 1-based index within the same type group (same order as the tab)
  const sameGroup = allSources.filter((s) =>
    isNoteSourceType(source.sourceType)
      ? isNoteSourceType(s.sourceType)
      : s.sourceType === source.sourceType,
  );
  const idx = sameGroup.findIndex((s) => s.id === sourceId);
  return `${prefix} ${idx >= 0 ? idx + 1 : 1}`;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

type TabGroup = {
  id: string;
  label: string;
  sources: SourceItem[];
};

function buildTabs(sources: SourceItem[]): TabGroup[] {
  const notes = sources.filter((s) => isNoteSourceType(s.sourceType));
  const emails = sources.filter((s) => s.sourceType === "email");
  const pdfs = sources.filter((s) => s.sourceType === "pdf");
  const others = sources.filter(
    (s) =>
      !isNoteSourceType(s.sourceType) &&
      !["email", "pdf"].includes(s.sourceType),
  );
  const tabs: TabGroup[] = [];
  if (notes.length > 0) tabs.push({ id: "notes", label: "Notes", sources: notes });
  if (emails.length > 0) tabs.push({ id: "email", label: "Email", sources: emails });
  if (pdfs.length > 0) tabs.push({ id: "pdf", label: "PDF", sources: pdfs });
  if (others.length > 0) tabs.push({ id: "other", label: "Other", sources: others });
  return tabs;
}

/** Verbose type label shown as fallback when no title is set. */
function sourceTypeLabel(t: string): string {
  switch (t) {
    case "internal_note": return "Internal note";
    case "agent_note":    return "Agent note";
    case "venue_note":    return "Venue note";
    case "email":         return "Email";
    case "pdf":           return "PDF";
    default:              return "Other";
  }
}

function SourceTypeIcon({ type }: { type: string }) {
  if (type === "email") return <Mail className="h-3 w-3 text-ink-400" />;
  if (type === "pdf")   return <File className="h-3 w-3 text-ink-400" />;
  return <FileText className="h-3 w-3 text-ink-400" />;
}

// ─── Source card ──────────────────────────────────────────────────────────────

/**
 * Renders one source document card.
 * `sourceLabel` is the user-facing identifier ("Email 1", "Note 2", etc.)
 * computed by the parent from the full allSources list via buildSourceLabel.
 */
function SourceCard({
  source,
  sourceLabel,
}: {
  source: SourceItem;
  sourceLabel: string;
}) {
  const dateStr = source.sourceDate
    ? new Date(source.sourceDate).toLocaleDateString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      })
    : null;

  return (
    <div className="rounded-lg ring-1 ring-ink-200/60 bg-white overflow-hidden">
      {/* Header row */}
      <div className="flex items-center justify-between px-4 py-2.5 bg-canvas-soft border-b border-ink-100/80">
        {/* Left: icon + numbered label + title */}
        <div className="flex items-center gap-2 min-w-0">
          <SourceTypeIcon type={source.sourceType} />
          <span className="text-[11px] font-semibold text-ink-700 shrink-0">
            {sourceLabel}
          </span>
          {source.title ? (
            <>
              <span className="text-ink-300 text-[11px] shrink-0">·</span>
              <span className="text-[12px] text-ink-600 truncate">
                {source.title}
              </span>
            </>
          ) : (
            <>
              <span className="text-ink-300 text-[11px] shrink-0">·</span>
              <span className="text-[12px] text-ink-500 truncate">
                {sourceTypeLabel(source.sourceType)}
              </span>
            </>
          )}
        </div>

        {/* Right: date only (type is now encoded in the label) */}
        {dateStr && (
          <span className="text-[11px] font-mono tabular text-ink-400 shrink-0 ml-3">
            {dateStr}
          </span>
        )}
      </div>

      {/* Raw text */}
      <div className="px-4 py-3">
        <pre className="text-[12.5px] text-ink-700 leading-relaxed whitespace-pre-wrap font-sans">
          {source.rawText}
        </pre>
      </div>
    </div>
  );
}

// ─── Main export ──────────────────────────────────────────────────────────────

/**
 * Tab switcher + source cards without an outer Card wrapper.
 * Embed this inside DealTermsCard or any other container.
 *
 * The tab bar sits outside the scroll area so it is always visible.
 * The source cards area uses h-[340px] overflow-y-auto so switching tabs
 * never changes the outer height of this component.
 */
export function SourceIntakeContent({ sources }: { sources: SourceItem[] }) {
  const tabs = buildTabs(sources);
  const [activeTabId, setActiveTabId] = useState(tabs[0]?.id ?? "notes");

  if (sources.length === 0) {
    return (
      <div className="text-[13px] text-ink-400">
        No deal documents on file yet.
      </div>
    );
  }

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];
  const hasMultipleTypes = tabs.length > 1;

  return (
    <div>
      {/* ── Tab bar — OUTSIDE the scroll area, always visible ── */}
      {hasMultipleTypes && (
        <div className="flex items-center gap-1 py-3 mb-1 border-b border-ink-100/80">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTabId(tab.id)}
                className={[
                  "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md",
                  "text-[12px] font-medium transition-colors",
                  isActive
                    ? "bg-ink-900 text-white"
                    : "text-ink-500 hover:text-ink-900 hover:bg-ink-100/60",
                ].join(" ")}
              >
                {tab.label}
                {tab.sources.length > 1 && (
                  <span
                    className={[
                      "text-[10px] rounded-full px-1.5 py-0.5 leading-none",
                      isActive
                        ? "bg-white/20 text-white"
                        : "bg-ink-200/60 text-ink-600",
                    ].join(" ")}
                  >
                    {tab.sources.length}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* ── Source cards — fixed height, scrollable ── */}
      {/* h-[340px] keeps the height stable across tab switches.             */}
      {/* The tab bar above adds ~50 px so total ≈ 390 px, close to the     */}
      {/* normal Deal Terms view height with min-h-[380px] on its wrapper.  */}
      <div
        className={[
          "h-[340px] overflow-y-auto pr-1 space-y-3",
          hasMultipleTypes ? "mt-3" : "",
        ].join(" ")}
      >
        {activeTab?.sources.map((source) => {
          const label =
            buildSourceLabel(source.id, sources) ??
            sourceTypeLabel(source.sourceType);
          return (
            <SourceCard key={source.id} source={source} sourceLabel={label} />
          );
        })}
      </div>
    </div>
  );
}
