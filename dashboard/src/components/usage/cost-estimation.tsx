"use client";

import { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { CHART_COLORS, SERIES_PALETTE, formatCompact } from "@/components/ui/chart-theme";
import { loadCustomPricing, formatUSD, type CostBreakdown, type ModelPrice } from "@/lib/model-pricing";
import {
  buildCostBreakdown,
  aggregateByProvider,
  formatRate,
  type UsageKey,
} from "@/lib/usage-cost-breakdown";

/* ── Helpers ──────────────────────────────────────────────── */

function CostBreakdownBar({
  baseColor,
  relativeWidth,
  breakdown,
  labels,
  className = "",
}: {
  baseColor: string;
  relativeWidth: number;
  breakdown: CostBreakdown;
  labels: { input: string; cached: string; cacheWrite: string; output: string };
  className?: string;
}) {
  if (relativeWidth <= 0 || breakdown.total <= 0) return null;

  // Column order (Input -> Cached -> Cache Write -> Output) fading cleanly
  // from full baseColor on the left toward --surface-base on the right.
  const segments = [
    {
      key: "input",
      label: labels.input,
      value: breakdown.input,
      color: baseColor,
    },
    {
      key: "cached",
      label: labels.cached,
      value: breakdown.cached,
      color: `color-mix(in srgb, ${baseColor} 65%, var(--surface-base))`,
    },
    ...(breakdown.cacheWrite > 0
      ? [
          {
            key: "cacheWrite",
            label: labels.cacheWrite,
            value: breakdown.cacheWrite,
            color: `color-mix(in srgb, ${baseColor} 48%, var(--surface-base))`,
          },
        ]
      : []),
    {
      key: "output",
      label: labels.output,
      value: breakdown.output,
      color: `color-mix(in srgb, ${baseColor} 30%, var(--surface-base))`,
    },
  ].filter((seg) => seg.value > 0);

  const summary = segments
    .map((seg) => `${seg.label}: ${formatUSD(seg.value)}`)
    .join(" · ");

  return (
    <div
      className={`h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-muted)] ${className}`}
      title={summary}
    >
      <div
        className="flex h-full overflow-hidden rounded-full"
        style={{ width: `${Math.min(100, relativeWidth)}%` }}
      >
        {segments.map((seg) => (
          <div
            key={seg.key}
            className="h-full"
            style={{
              width: `${(seg.value / breakdown.total) * 100}%`,
              backgroundColor: seg.color,
            }}
            title={`${seg.label}: ${formatUSD(seg.value)}`}
          />
        ))}
      </div>
    </div>
  );
}

/* ── Types ────────────────────────────────────────────────── */

interface CostEstimationProps {
  keys: Record<string, UsageKey>;
  livePricing?: Record<string, ModelPrice>;
}

type BreakdownTab = "models" | "providers";

/* ── Component ────────────────────────────────────────────── */

export function CostEstimation({
  keys,
  livePricing,
}: CostEstimationProps) {
  const t = useTranslations("usage");
  const [activeTab, setActiveTab] = useState<BreakdownTab>("models");
  const [unpricedExpanded, setUnpricedExpanded] = useState(false);

  const customPricing = useMemo(() => loadCustomPricing(), []);
  const costBreakdown = useMemo(
    () => buildCostBreakdown(keys, customPricing, livePricing),
    [keys, customPricing, livePricing]
  );

  const providerCostList = useMemo(
    () => aggregateByProvider(costBreakdown),
    [costBreakdown]
  );

  const totalEstimatedCost = useMemo(
    () => costBreakdown.reduce((sum, e) => sum + e.estimatedCost, 0),
    [costBreakdown]
  );

  const unpricedModels = useMemo(() => costBreakdown.filter((e) => !e.priced), [costBreakdown]);
  const pricedModels = useMemo(() => costBreakdown.filter((e) => e.priced), [costBreakdown]);

  if (costBreakdown.length === 0) {
    return <p className="py-6 text-center text-sm text-[var(--text-muted)]">{t("noUsageData")}</p>;
  }

  const isUnpricedOpen = unpricedExpanded || pricedModels.length === 0;
  const maxModelCost = Math.max(0, ...costBreakdown.map((m) => m.estimatedCost));
  const maxProviderCost = Math.max(0, ...providerCostList.map((p) => p.estimatedCost));
  const hasCacheWrites = costBreakdown.some((entry) => entry.cacheWriteTokens > 0);

  const tokenLabels = {
    input: t("input"),
    cached: t("cached"),
    cacheWrite: t("cacheWrite"),
    output: t("output"),
  };

  const getTokenCells = (entry: (typeof costBreakdown)[number]) => [
    { key: "input", label: t("input"), value: entry.inputTokens },
    { key: "cached", label: t("cached"), value: entry.cachedTokens },
    ...(hasCacheWrites ? [{ key: "cacheWrite", label: t("cacheWrite"), value: entry.cacheWriteTokens }] : []),
    { key: "output", label: t("output"), value: entry.outputTokens },
  ];

  const tokenGridCols = hasCacheWrites ? "grid-cols-4" : "grid-cols-3";
  const desktopColCount = hasCacheWrites ? 9 : 8;

  return (
    <section className="space-y-4">
      <div>
        {/* Toolbar: By Model / By Provider */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--surface-border)] pb-2.5">
          <div
            role="group"
            aria-label={t("costBreakdownTitle")}
            className="inline-flex rounded-md border border-[var(--surface-border)] bg-[var(--surface-muted)]/60 p-0.5"
          >
            <button
              type="button"
              aria-pressed={activeTab === "models"}
              onClick={() => setActiveTab("models")}
              className={`cursor-pointer rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                activeTab === "models"
                  ? "bg-[var(--accent)] text-[var(--surface-base)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {t("byModelTab")}{" "}
              <span className="ml-1 text-[10px] tabular-nums opacity-75">
                {costBreakdown.length}
              </span>
            </button>
            <button
              type="button"
              aria-pressed={activeTab === "providers"}
              onClick={() => setActiveTab("providers")}
              className={`cursor-pointer rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                activeTab === "providers"
                  ? "bg-[var(--accent)] text-[var(--surface-base)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {t("byProviderTab")}{" "}
              <span className="ml-1 text-[10px] tabular-nums opacity-75">
                {providerCostList.length}
              </span>
            </button>
          </div>
        </div>

        {/* Tab 1: Model Cost Breakdown */}
        {activeTab === "models" && (() => {
          const rows = pricedModels.map((entry, idx) => {
            const relativeWidth =
              maxModelCost > 0
                ? Math.max((entry.estimatedCost / maxModelCost) * 100, entry.estimatedCost > 0 ? 2 : 0)
                : 0;
            const color = SERIES_PALETTE[idx % SERIES_PALETTE.length] ?? CHART_COLORS.primary;
            const sharePct = totalEstimatedCost > 0 ? (entry.estimatedCost / totalEstimatedCost) * 100 : 0;
            return { entry, color, relativeWidth, sharePct };
          });

          return (
            <>
              {/* Compact Vertical List (Mobile / Tablet) */}
              <div className="divide-y divide-[var(--surface-border)]/60 lg:hidden">
                {rows.map(({ entry, color, relativeWidth, sharePct }) => (
                  <div key={entry.model} className="space-y-2 py-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-mono text-xs font-medium text-[var(--text-primary)]" title={entry.model}>
                          {entry.model}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                          <span className="inline-block rounded border border-[var(--surface-border)] bg-[var(--surface-muted)] px-1.5 py-0 text-[10px] text-[var(--text-secondary)]">
                            {entry.provider}
                          </span>
                          <span className="tabular-nums">{entry.requests.toLocaleString()} {t("requestsHeader").toLowerCase()}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono text-[10px] tabular-nums">
                            {formatRate(entry)}
                          </span>
                        </div>
                      </div>
                      <div className="shrink-0 text-right tabular-nums">
                        <span className="block text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                          {formatUSD(entry.estimatedCost)}
                        </span>
                        {totalEstimatedCost > 0 && (
                          <span className="block text-[10px] text-[var(--text-muted)]">
                            {sharePct.toFixed(1)}%
                          </span>
                        )}
                      </div>
                    </div>

                    <CostBreakdownBar
                      baseColor={color}
                      relativeWidth={relativeWidth}
                      breakdown={entry.costBreakdown}
                      labels={tokenLabels}
                    />

                    <div className={`grid ${tokenGridCols} gap-2 text-[11px] tabular-nums`}>
                      {getTokenCells(entry).map((cell) => (
                        <div key={cell.key} className="min-w-0" title={cell.value.toLocaleString()}>
                          <span className="block truncate text-[10px] font-medium uppercase tracking-[0.04em] text-[var(--text-muted)]">
                            {cell.label}
                          </span>
                          <span className="block truncate font-medium text-[var(--text-secondary)]">
                            {formatCompact(cell.value)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}

                {unpricedModels.length > 0 && (
                  <div className="py-1">
                    <button
                      type="button"
                      aria-expanded={isUnpricedOpen}
                      onClick={() => setUnpricedExpanded((prev) => !prev)}
                      className="flex w-full cursor-pointer items-center justify-between rounded bg-[var(--surface-muted)]/70 px-2.5 py-2 text-left text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-muted)] hover:text-[var(--text-primary)]"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <span aria-hidden="true" className="text-[9px]">{isUnpricedOpen ? "\u25BC" : "\u25B6"}</span>
                        <span>{t("unpricedModels")} ({unpricedModels.length})</span>
                      </span>
                      <span className="tabular-nums font-normal">
                        {unpricedModels.reduce((sum, m) => sum + m.requests, 0).toLocaleString()} {t("requestsHeader").toLowerCase()}
                      </span>
                    </button>
                    {isUnpricedOpen && (
                      <div className="divide-y divide-[var(--surface-border)]/40 px-1">
                        {unpricedModels.map((entry) => (
                          <div key={entry.model} className="space-y-1.5 py-2.5">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <span className="block truncate font-mono text-xs font-medium text-[var(--text-primary)]" title={entry.model}>
                                  {entry.model}
                                </span>
                                <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                  <span className="inline-block rounded border border-[var(--surface-border)] bg-[var(--surface-muted)] px-1.5 py-0 text-[10px] text-[var(--text-secondary)]">
                                    {entry.provider}
                                  </span>
                                </div>
                              </div>
                              <span className="shrink-0 text-[11px] tabular-nums text-[var(--text-secondary)]">
                                {entry.requests.toLocaleString()} {t("requestsHeader").toLowerCase()}
                              </span>
                            </div>
                            <div className={`grid ${tokenGridCols} gap-2 text-[11px] tabular-nums`}>
                              {getTokenCells(entry).map((cell) => (
                                <div key={cell.key} className="min-w-0" title={cell.value.toLocaleString()}>
                                  <span className="block truncate text-[10px] uppercase tracking-[0.04em] text-[var(--text-muted)]">
                                    {cell.label}
                                  </span>
                                  <span className="block truncate text-[var(--text-secondary)]">
                                    {formatCompact(cell.value)}
                                  </span>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Desktop Table */}
              <div className="hidden overflow-x-auto lg:block">
                <table className="w-full text-xs">
                  <thead className="border-b border-[var(--surface-border)] bg-[var(--surface-base)]">
                    <tr>
                      <th className="px-4 py-2 text-left text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                        {t("modelHeader")}
                      </th>
                      <th className="px-3 py-2 text-left text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                        {t("providerHeader")}
                      </th>
                      <th className="px-3 py-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                        {t("requestsHeader")}
                      </th>
                      <th className="px-3 py-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                        {t("input")}
                      </th>
                      <th className="px-3 py-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                        {t("cached")}
                      </th>
                      {hasCacheWrites && (
                        <th className="px-3 py-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                          {t("cacheWrite")}
                        </th>
                      )}
                      <th className="px-3 py-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                        {t("output")}
                      </th>
                      <th className="px-3 py-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                        {t("rateHeader")}
                      </th>
                      <th className="px-4 py-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">
                        {t("estCostHeader")}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--surface-border)]/60">
                    {rows.map(({ entry, color, relativeWidth, sharePct }) => (
                      <tr key={entry.model} className="transition-colors hover:bg-[var(--surface-muted)]/50">
                        <td className="px-4 py-2">
                          <div className="max-w-[240px] truncate font-mono text-[11px] font-medium text-[var(--text-primary)]" title={entry.model}>
                            {entry.model}
                          </div>
                          <CostBreakdownBar
                            baseColor={color}
                            relativeWidth={relativeWidth}
                            breakdown={entry.costBreakdown}
                            labels={tokenLabels}
                            className="mt-1 max-w-[180px]"
                          />
                        </td>
                        <td className="px-3 py-2">
                          <span className="inline-block rounded border border-[var(--surface-border)] bg-[var(--surface-muted)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                            {entry.provider}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums text-[var(--text-secondary)]">
                          {entry.requests.toLocaleString()}
                        </td>
                        {getTokenCells(entry).map((cell) => (
                          <td
                            key={cell.key}
                            className="px-3 py-2 text-right tabular-nums text-[var(--text-secondary)]"
                            title={cell.value.toLocaleString()}
                          >
                            {formatCompact(cell.value)}
                          </td>
                        ))}
                        <td className="px-3 py-2 text-right font-mono text-[11px] tabular-nums text-[var(--text-muted)]">
                          {formatRate(entry)}
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums">
                          <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                            {formatUSD(entry.estimatedCost)}
                          </span>
                          {totalEstimatedCost > 0 && (
                            <span className="ml-1.5 text-[10px] text-[var(--text-muted)]">
                              {sharePct.toFixed(1)}%
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}

                    {unpricedModels.length > 0 && (
                      <>
                        <tr>
                          <td colSpan={desktopColCount} className="p-0">
                            <button
                              type="button"
                              aria-expanded={isUnpricedOpen}
                              onClick={() => setUnpricedExpanded((prev) => !prev)}
                              className="flex w-full cursor-pointer items-center justify-between bg-[var(--surface-muted)]/70 px-4 py-2 text-left text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)] transition-colors hover:bg-[var(--surface-muted)] hover:text-[var(--text-primary)]"
                            >
                              <span className="inline-flex items-center gap-1.5">
                                <span aria-hidden="true" className="text-[9px]">{isUnpricedOpen ? "\u25BC" : "\u25B6"}</span>
                                <span>{t("unpricedModels")} ({unpricedModels.length})</span>
                              </span>
                              <span className="tabular-nums font-normal">
                                {unpricedModels.reduce((sum, m) => sum + m.requests, 0).toLocaleString()} {t("requestsHeader").toLowerCase()}
                              </span>
                            </button>
                          </td>
                        </tr>
                        {isUnpricedOpen && unpricedModels.map((entry) => (
                          <tr key={entry.model} className="transition-colors hover:bg-[var(--surface-muted)]/40">
                            <td className="max-w-[240px] truncate px-4 py-2 font-mono text-[11px] text-[var(--text-secondary)]" title={entry.model}>
                              {entry.model}
                            </td>
                            <td className="px-3 py-2">
                              <span className="inline-block rounded border border-[var(--surface-border)] bg-[var(--surface-muted)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                                {entry.provider}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-[var(--text-secondary)]">
                              {entry.requests.toLocaleString()}
                            </td>
                            {getTokenCells(entry).map((cell) => (
                              <td key={cell.key} className="px-3 py-2 text-right tabular-nums text-[var(--text-muted)]" title={cell.value.toLocaleString()}>
                                {formatCompact(cell.value)}
                              </td>
                            ))}
                            <td className="px-3 py-2 text-right text-[var(--text-muted)]">{"\u2014"}</td>
                            <td className="px-4 py-2 text-right text-[var(--text-muted)]">{"\u2014"}</td>
                          </tr>
                        ))}
                      </>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          );
        })()}

        {/* Tab 2: Provider Cost Breakdown */}
        {activeTab === "providers" && (
          <div className="divide-y divide-[var(--surface-border)]/60 px-1 sm:px-4">
            {providerCostList.map((prov, index) => {
              const pct = totalEstimatedCost > 0 ? (prov.estimatedCost / totalEstimatedCost) * 100 : 0;
              const barWidth =
                maxProviderCost > 0
                  ? Math.max((prov.estimatedCost / maxProviderCost) * 100, prov.estimatedCost > 0 ? 2 : 0)
                  : 0;
              const color = SERIES_PALETTE[index % SERIES_PALETTE.length] ?? CHART_COLORS.primary;

              return (
                <div key={prov.provider} className="space-y-1.5 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ backgroundColor: color }}
                      />
                      <span className="truncate font-medium text-[var(--text-primary)]">
                        {prov.provider}
                      </span>
                      <span className="shrink-0 text-[11px] tabular-nums text-[var(--text-muted)]">
                        {t("providerStats", {
                          models: prov.models,
                          requests: formatCompact(prov.requests),
                        })}
                      </span>
                    </div>
                    <div className="shrink-0 text-right tabular-nums">
                      <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                        {formatUSD(prov.estimatedCost)}
                      </span>
                      {totalEstimatedCost > 0 && (
                        <span className="ml-1.5 text-[11px] text-[var(--text-muted)]">
                          ({pct.toFixed(1)}%)
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--surface-muted)]">
                    <div
                      className="h-full rounded-full transition-[width] duration-500"
                      style={{
                        width: `${Math.min(100, barWidth)}%`,
                        backgroundColor: color,
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Concise Disclaimer Footer */}
        <div className="border-t border-[var(--surface-border)] pt-2 text-[10px] text-[var(--text-muted)]">
          {t("costDisclaimerPart1")}{" "}
          {t("costDisclaimerPart2")}{" "}
          <code className="rounded bg-[var(--surface-muted)] px-1 text-[9px]">cliproxy-custom-pricing</code>.{" "}
          {t("costDisclaimerPart3")}
        </div>
      </div>
    </section>
  );
}
