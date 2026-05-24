"use client";

/**
 * Module 3 — Settlement Worksheet
 *
 * Interactive client component. Accepts serializable actuals + ParsedDealTerms
 * from the server page, manages AssumptionSelection[] state, calls
 * calculateFromParsedTerms synchronously on every render, and displays:
 *
 *   1. Hero section — centered total, "Assumption preview" pill, official-record
 *      comparison.
 *   2. Settlement Worksheet card — split layout (worksheet lines | assumptions
 *      panel).
 *   3. Formula applied section — formula string + warnings.
 *   4. Bonuses not triggered card (when present).
 *
 * No runtime LLM calls. No hardcoded show or artist logic.
 */

import { useState, useMemo } from "react";
import { CheckCircle2, AlertTriangle, Info, Zap } from "lucide-react";
import type { TicketSale, Expense, Comp } from "@/db/schema";
import type {
  ParsedDealTerms,
  AssumptionSelection,
  AssumptionGroupType,
  AssumptionOption,
  WorksheetLine,
  StepSource,
  AmbiguityFlag,
  CalculationWarning,
} from "@/lib/settlement/types";
import { ASSUMPTION_REGISTRY } from "@/lib/settlement/registries";
import { calculateFromParsedTerms } from "@/lib/settlement/calculator";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { PlainBadge } from "@/components/ui/badge";
import { formatMoney } from "@/lib/format";

// ─── Constants ────────────────────────────────────────────────────────────────

const GROUP_LABELS: Record<AssumptionGroupType, string> = {
  recoup_treatment:           "Recoup treatment",
  expense_adjustment:         "Expense adjustment",
  expense_cap_scope:          "Expense cap scope",
  comp_gross_adjustment:      "Comp gross treatment",
  bonus_basis:                "Bonus basis",
  bonus_stacking:             "Bonus stacking",
  tier_basis:                 "Tier basis",
  percentage_basis:           "Percentage basis",
  manual_deal_value_override: "Manual value override",
};

/**
 * Fallback description when an assumption group has no associated ambiguity
 * flags (e.g. expense_cap_scope shown by default for net-calculating deals).
 */
const GROUP_DEFAULT_DESCRIPTIONS: Partial<Record<AssumptionGroupType, string>> = {
  expense_cap_scope:
    "Choose how to scope expenses for this deal. Defaults to all pass-through expenses.",
};

const SOURCE_META: Record<StepSource, { label: string; classes: string }> = {
  tickets:    { label: "Tickets",    classes: "bg-sky-50 text-sky-700" },
  deal:       { label: "Deal",       classes: "bg-brand-50 text-brand-700" },
  expenses:   { label: "Expenses",   classes: "bg-amber-50 text-amber-700" },
  recoup:     { label: "Recoup",     classes: "bg-rose-50 text-rose-700" },
  assumption: { label: "Assumption", classes: "bg-violet-50 text-violet-700" },
  bonus:      { label: "Bonus",      classes: "bg-emerald-50 text-emerald-700" },
};

// ─── Public props ─────────────────────────────────────────────────────────────

export type WorksheetCardProps = {
  parsedTerms: ParsedDealTerms;
  ticketSales: TicketSale[];
  expenses: Expense[];
  comps: Comp[];
  venueCapacity: number | undefined;
  /** totalToArtist from an existing settlement record, for comparison. */
  existingTotalToArtist: number | null;
};

// ─── Main component ───────────────────────────────────────────────────────────

export function WorksheetCard({
  parsedTerms,
  ticketSales,
  expenses,
  comps,
  venueCapacity,
  existingTotalToArtist,
}: WorksheetCardProps) {
  // ── State ──────────────────────────────────────────────────────────────────
  const [selections, setSelections] = useState<AssumptionSelection[]>([]);

  // ── Calculation ───────────────────────────────────────────────────────────
  // calculateFromParsedTerms is a pure function — runs synchronously every render.
  const actuals = { ticketSales, expenses, comps, venueCapacity };

  const assumptionsInput =
    selections.length > 0
      ? {
          showId: parsedTerms.showId,
          selections,
          createdByUserId: "preview",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }
      : undefined;

  const result = calculateFromParsedTerms(parsedTerms, actuals, assumptionsInput);

  // ── Assumption groups ─────────────────────────────────────────────────────
  // Primarily derived from open ambiguity flags that have an assumptionGroup.
  // Additionally, certain groups are always shown for specific deal types
  // regardless of whether a flag is present (e.g. expense_cap_scope for
  // vs/percentage_of_net/door deals where expenses affect the formula).
  const assumptionGroups = useMemo((): {
    group: AssumptionGroupType;
    flags: AmbiguityFlag[];
  }[] => {
    const seen = new Set<AssumptionGroupType>();
    const groups: { group: AssumptionGroupType; flags: AmbiguityFlag[] }[] = [];
    for (const flag of parsedTerms.ambiguityFlags) {
      if (flag.status !== "open" || !flag.assumptionGroup) continue;
      const g = flag.assumptionGroup;
      if (seen.has(g)) {
        groups.find((x) => x.group === g)!.flags.push(flag);
      } else {
        seen.add(g);
        groups.push({ group: g, flags: [flag] });
      }
    }

    // Always show expense_cap_scope for deal types where expenses factor into
    // the artist payment formula. This keeps the control visible even when no
    // expense_cap_scope_unclear flag was generated (e.g. the deal is clear but
    // the user still needs to choose between "all expenses" or a negotiated
    // adjustment).
    const dealType = parsedTerms.baseDeal.dealType;
    const needsExpenseCapScope = ["vs", "percentage_of_net", "door"].includes(dealType);
    if (needsExpenseCapScope && !seen.has("expense_cap_scope")) {
      groups.push({ group: "expense_cap_scope", flags: [] });
    }

    return groups;
  }, [parsedTerms.ambiguityFlags, parsedTerms.baseDeal.dealType]);

  // ── Selection helpers ─────────────────────────────────────────────────────

  function getSelected(group: AssumptionGroupType): AssumptionSelection | undefined {
    return selections.find((s) => s.assumptionGroup === group);
  }

  function getSelectedOverrides(): AssumptionSelection[] {
    return selections.filter((s) => s.assumptionGroup === "manual_deal_value_override");
  }

  function handleSelect(
    group: AssumptionGroupType,
    optionId: string,
    manualValue?: number,
  ) {
    if (group === "manual_deal_value_override") {
      // Independent per-option; toggle each entry separately.
      setSelections((prev) => {
        const without = prev.filter(
          (s) => !(s.assumptionGroup === group && s.selectedOption === optionId),
        );
        if (manualValue == null) return without; // clear if no value
        return [...without, { assumptionGroup: group, selectedOption: optionId, manualValue }];
      });
    } else {
      // Radio — replace existing selection in this group.
      setSelections((prev) => [
        ...prev.filter((s) => s.assumptionGroup !== group),
        { assumptionGroup: group, selectedOption: optionId, manualValue },
      ]);
    }
  }

  // ── Derived values ────────────────────────────────────────────────────────
  const diff =
    existingTotalToArtist != null
      ? result.totalToArtist - existingTotalToArtist
      : null;

  return (
    <div className="space-y-5">
      {/* 1 — Hero */}
      <HeroSection
        totalToArtist={result.totalToArtist}
        existingTotalToArtist={existingTotalToArtist}
        diff={diff}
        hasSelections={selections.length > 0}
        warnings={result.warnings}
      />

      {/* 2 — Worksheet card */}
      <Card accent="brand">
        <CardHeader>
          <div>
            <CardTitle>Settlement Worksheet</CardTitle>
            <CardDescription>
              Every number traces to tickets, expenses, deal terms, or a
              selected assumption.
            </CardDescription>
          </div>
          <PlainBadge variant="default">
            Preview only · Does not update official record
          </PlainBadge>
        </CardHeader>

        <CardContent className="p-0 overflow-hidden rounded-b-xl">
          <div
            className={
              assumptionGroups.length > 0
                ? "flex divide-x divide-ink-100/80"
                : ""
            }
          >
            {/* Worksheet lines */}
            <div className="flex-1 min-w-0 divide-y divide-ink-100/60 px-6 pt-1 pb-4">
              {result.worksheetLines.map((line) => (
                <WorksheetLineRow key={line.id} line={line} />
              ))}
            </div>

            {/* Assumptions panel */}
            {assumptionGroups.length > 0 && (
              <div className="w-[272px] shrink-0 px-5 py-4 bg-canvas-soft/70 space-y-5">
                <div>
                  <div className="eyebrow text-[10px] text-ink-500 mb-0.5">
                    Assumptions
                  </div>
                  <div className="text-[11.5px] text-ink-400 leading-snug">
                    Changes recalculate instantly.
                  </div>
                </div>
                {assumptionGroups.map(({ group, flags }) => (
                  <AssumptionGroupControl
                    key={group}
                    group={group}
                    flags={flags}
                    options={ASSUMPTION_REGISTRY[group]}
                    selected={getSelected(group)}
                    selectedOverrides={
                      group === "manual_deal_value_override"
                        ? getSelectedOverrides()
                        : undefined
                    }
                    onSelect={(optionId, manualValue) =>
                      handleSelect(group, optionId, manualValue)
                    }
                  />
                ))}
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* 3 — Formula applied + warnings */}
      {result.finalFormula && (
        <FormulaSection
          formula={result.finalFormula}
          warnings={result.warnings}
        />
      )}

      {/* 4 — Bonuses not triggered */}
      {result.bonusesNotTriggered.length > 0 && (
        <Card>
          <CardHeader>
            <div>
              <CardTitle>Bonuses not triggered</CardTitle>
              <CardDescription>
                Structured bonuses on this deal that didn&apos;t hit. Shown for
                transparency.
              </CardDescription>
            </div>
          </CardHeader>
          <CardContent className="divide-y divide-ink-100/80">
            {result.bonusesNotTriggered.map((b, i) => (
              <div
                key={i}
                className="py-3 flex items-baseline justify-between gap-4"
              >
                <div className="min-w-0">
                  <div className="text-[13px] text-ink-500 line-through">
                    {b.label}
                  </div>
                  <div className="text-[11.5px] text-ink-400 mt-0.5">
                    {b.reason}
                  </div>
                </div>
                <div className="text-[12.5px] text-ink-300 font-mono tabular line-through">
                  {formatMoney(b.amount)}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

// ─── Hero section ─────────────────────────────────────────────────────────────

function HeroSection({
  totalToArtist,
  existingTotalToArtist,
  diff,
  hasSelections,
  warnings,
}: {
  totalToArtist: number;
  existingTotalToArtist: number | null;
  diff: number | null;
  hasSelections: boolean;
  warnings: CalculationWarning[];
}) {
  const hasOpenAmbiguity = warnings.some((w) => w.type === "open_ambiguity");

  return (
    <div className="text-center py-10">
      <div className="eyebrow text-[10px] text-ink-400 mb-3">
        Total to artist
      </div>
      <div
        className="text-[72px] font-mono tabular font-bold text-ink-900 leading-none"
        style={{ letterSpacing: "-0.03em" }}
      >
        {formatMoney(totalToArtist)}
      </div>

      {/* Status pills */}
      <div className="flex items-center justify-center gap-2 mt-4 flex-wrap">
        {hasSelections && (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-brand-50 text-brand-800 ring-1 ring-brand-200/60">
            <Zap className="h-3 w-3" />
            Assumption preview
          </span>
        )}
        {hasOpenAmbiguity && !hasSelections && (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium bg-sky-50 text-sky-800 ring-1 ring-sky-200/60">
            <Info className="h-3 w-3" />
            Default assumptions used
          </span>
        )}
      </div>

      {/* Official record comparison */}
      {existingTotalToArtist != null && (
        <div className="mt-3">
          {diff === 0 ? (
            <div className="inline-flex items-center gap-1.5 text-[12px] text-brand-700 font-medium">
              <CheckCircle2 className="h-3.5 w-3.5" />
              Matches official record ({formatMoney(existingTotalToArtist)})
            </div>
          ) : (
            <div
              className={`inline-flex items-center gap-1.5 text-[12px] font-medium ${
                Math.abs(diff!) > 1000 ? "text-rose-700" : "text-amber-700"
              }`}
            >
              <AlertTriangle className="h-3.5 w-3.5" />
              Differs by {diff! > 0 ? "+" : ""}
              {formatMoney(diff!)} from official record (
              {formatMoney(existingTotalToArtist)})
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Worksheet line row ───────────────────────────────────────────────────────

function SourceBadge({ source }: { source: StepSource }) {
  const meta = SOURCE_META[source];
  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 rounded text-[9px] font-medium uppercase tracking-wide ${meta.classes}`}
    >
      {meta.label}
    </span>
  );
}

function WorksheetLineRow({ line }: { line: WorksheetLine }) {
  const isDeduction = line.value < 0;

  if (line.isFinal) {
    return (
      <div className="flex items-baseline justify-between py-3.5 mt-1">
        <div className="flex items-center gap-2">
          <span className="text-[13.5px] font-semibold text-ink-900">
            {line.label}
          </span>
          <SourceBadge source={line.source} />
        </div>
        <span
          className="text-[22px] font-mono tabular font-bold text-ink-900"
          style={{ letterSpacing: "-0.02em" }}
        >
          {formatMoney(line.value)}
        </span>
      </div>
    );
  }

  if (line.isNotTriggered) {
    return (
      <div className="flex items-baseline justify-between py-2 opacity-40">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[12.5px] text-ink-500 line-through">
              {line.label}
            </span>
            <SourceBadge source={line.source} />
          </div>
          {line.note && (
            <div className="text-[11px] text-ink-400 mt-0.5 leading-snug">
              {line.note}
            </div>
          )}
        </div>
        <span className="text-[13px] font-mono tabular text-ink-300 line-through shrink-0 ml-4">
          {formatMoney(line.value)}
        </span>
      </div>
    );
  }

  if (line.isSubtotal) {
    return (
      <div className="flex items-start justify-between py-2.5 font-medium">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[12.5px] text-ink-800">{line.label}</span>
            <SourceBadge source={line.source} />
          </div>
          {line.note && (
            <div className="text-[11px] text-ink-400 mt-0.5 leading-snug max-w-[300px]">
              {line.note}
            </div>
          )}
        </div>
        <span className="text-[13.5px] font-mono tabular text-ink-800 shrink-0 ml-4">
          {formatMoney(line.value)}
        </span>
      </div>
    );
  }

  // Standard line
  return (
    <div className="flex items-start justify-between py-2.5">
      <div>
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-[13px] text-ink-600">{line.label}</span>
          <SourceBadge source={line.source} />
        </div>
        {line.note && (
          <div className="text-[11px] text-ink-400 mt-0.5 leading-snug max-w-[300px]">
            {line.note}
          </div>
        )}
      </div>
      <span
        className={`text-[13.5px] font-mono tabular shrink-0 ml-4 ${
          isDeduction ? "text-rose-700" : "text-ink-900"
        }`}
      >
        {formatMoney(line.value)}
      </span>
    </div>
  );
}

// ─── Assumption group control ─────────────────────────────────────────────────

function AssumptionGroupControl({
  group,
  flags,
  options,
  selected,
  selectedOverrides,
  onSelect,
}: {
  group: AssumptionGroupType;
  flags: AmbiguityFlag[];
  options: readonly AssumptionOption[];
  selected: AssumptionSelection | undefined;
  selectedOverrides: AssumptionSelection[] | undefined;
  onSelect: (optionId: string, manualValue?: number) => void;
}) {
  return (
    <div>
      <div className="text-[11.5px] font-semibold text-ink-900 mb-1">
        {GROUP_LABELS[group]}
      </div>
      {flags.length === 0 ? (
        <div className="text-[10.5px] text-ink-400 mb-2 leading-snug">
          {GROUP_DEFAULT_DESCRIPTIONS[group] ?? "Select an option to override the default."}
        </div>
      ) : flags.length === 1 ? (
        <div className="text-[10.5px] text-ink-400 mb-2 leading-snug">
          {flags[0].evidence.length > 100
            ? flags[0].evidence.slice(0, 100) + "…"
            : flags[0].evidence}
        </div>
      ) : (
        <div className="text-[10.5px] text-ink-400 mb-2 leading-snug">
          {flags.length} open flags in this group.
        </div>
      )}
      <div className="space-y-1.5">
        {options.map((opt) => {
          const isSelected =
            group === "manual_deal_value_override"
              ? (selectedOverrides ?? []).some(
                  (s) => s.selectedOption === opt.id,
                )
              : selected?.selectedOption === opt.id;
          const currentManualValue =
            group === "manual_deal_value_override"
              ? (selectedOverrides ?? []).find(
                  (s) => s.selectedOption === opt.id,
                )?.manualValue
              : selected?.manualValue;

          return (
            <AssumptionOptionCard
              key={opt.id}
              option={opt}
              isSelected={isSelected}
              currentManualValue={currentManualValue}
              onSelect={onSelect}
            />
          );
        })}
      </div>
    </div>
  );
}

// ─── Assumption option card ───────────────────────────────────────────────────

function AssumptionOptionCard({
  option,
  isSelected,
  currentManualValue,
  onSelect,
}: {
  option: AssumptionOption;
  isSelected: boolean;
  currentManualValue: number | undefined;
  onSelect: (optionId: string, manualValue?: number) => void;
}) {
  // Local input state for options that require a manual value.
  // Seeded from currentManualValue at mount; thereafter controlled by the input.
  const [inputText, setInputText] = useState(
    currentManualValue != null ? String(currentManualValue) : "",
  );

  const handleCardClick = () => {
    if (option.requiresManualValue) return; // interaction is via input/focus
    onSelect(option.id);
  };

  return (
    <div
      role={option.requiresManualValue ? undefined : "button"}
      onClick={option.requiresManualValue ? undefined : handleCardClick}
      className={[
        "rounded-lg border px-2.5 py-2 transition-colors",
        option.requiresManualValue ? "" : "cursor-pointer",
        isSelected
          ? "border-brand-400/80 bg-brand-50/60"
          : "border-ink-200/60 bg-white hover:bg-ink-50/40",
      ].join(" ")}
    >
      {/* Label row */}
      <div className="flex items-center gap-1.5">
        <div
          className={`h-2.5 w-2.5 rounded-full border-2 shrink-0 transition-colors ${
            isSelected
              ? "border-brand-600 bg-brand-600"
              : "border-ink-300 bg-white"
          }`}
        />
        <span className="text-[11.5px] font-medium text-ink-900 leading-tight">
          {option.label}
        </span>
      </div>

      {/* Effect description */}
      <div className="text-[10.5px] text-ink-400 mt-1 ml-4 leading-snug">
        {option.calculationEffect}
      </div>

      {/* Manual value input — visible when option requires one */}
      {option.requiresManualValue && (
        <div className="mt-2 ml-4">
          <input
            type="number"
            value={inputText}
            placeholder="Enter amount…"
            className={[
              "w-full rounded border px-2 py-1.5 text-[11.5px] font-mono text-ink-900",
              "focus:outline-none focus:ring-1 focus:ring-brand-400/80",
              isSelected
                ? "border-brand-300/80 bg-white"
                : "border-ink-200/60 bg-canvas-soft/60",
            ].join(" ")}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              setInputText(e.target.value);
              const num = parseFloat(e.target.value);
              if (!isNaN(num)) {
                onSelect(option.id, num);
              }
            }}
            onBlur={(e) => {
              // Deselect if input is cleared
              if (e.target.value.trim() === "") {
                onSelect(option.id, undefined);
              }
            }}
          />
        </div>
      )}
    </div>
  );
}

// ─── Formula section ──────────────────────────────────────────────────────────

function FormulaSection({
  formula,
  warnings,
}: {
  formula: string;
  warnings: CalculationWarning[];
}) {
  const hasOpenAmbiguity = warnings.some((w) => w.type === "open_ambiguity");
  const otherWarnings = warnings.filter((w) => w.type !== "open_ambiguity");

  return (
    <div className="space-y-2.5">
      {/* Formula string */}
      <div className="rounded-lg border border-ink-200/60 bg-canvas-soft px-4 py-3">
        <div className="eyebrow text-[10px] text-ink-400 mb-1.5">
          Formula applied
        </div>
        <div className="text-[12px] font-mono text-ink-700 leading-relaxed break-all">
          {formula}
        </div>
      </div>

      {/* Default-assumptions notice */}
      {hasOpenAmbiguity && (
        <div className="flex items-start gap-2.5 rounded-lg border border-sky-200/70 bg-sky-50/60 px-4 py-3">
          <Info className="h-3.5 w-3.5 text-sky-700 mt-0.5 shrink-0" />
          <span className="text-[12.5px] text-sky-900 leading-snug">
            Default assumptions used — review before sharing.
          </span>
        </div>
      )}

      {/* Other warnings */}
      {otherWarnings.map((w, i) => (
        <div
          key={i}
          className="flex items-start gap-2.5 rounded-lg border border-amber-200/70 bg-amber-50/60 px-4 py-3"
        >
          <AlertTriangle className="h-3.5 w-3.5 text-amber-700 mt-0.5 shrink-0" />
          <span className="text-[12.5px] text-amber-900 leading-snug">
            {w.message}
          </span>
        </div>
      ))}
    </div>
  );
}
