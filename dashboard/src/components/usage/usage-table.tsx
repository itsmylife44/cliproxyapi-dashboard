"use client";

import React, { useMemo, useState } from "react";
import { useTranslations } from "next-intl";
import { formatUSD, loadCustomPricing, type ModelPrice } from "@/lib/model-pricing";
import { buildKeyCostBreakdown, type UsageKey } from "@/lib/usage-cost-breakdown";

interface KeyUsage extends UsageKey {
  username?: string;
  userId?: string;
  reasoningTokens: number;
  cachedTokens: number;
  successCount: number;
  failureCount: number;
}

interface UsageTableProps {
  keys: Record<string, KeyUsage>;
  isAdmin: boolean;
  livePricing?: Record<string, ModelPrice>;
}

export function UsageTable({ keys, isAdmin, livePricing }: UsageTableProps) {
  const t = useTranslations("usage");
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());
  const customPricing = useMemo(() => loadCustomPricing(), []);

  const rows = useMemo(
    () =>
      Object.entries(keys)
        .sort(([, a], [, b]) => b.totalTokens - a.totalTokens)
        .map(([authIndex, keyUsage]) => {
          const modelCosts = buildKeyCostBreakdown(keyUsage.models, customPricing, livePricing);
          return {
            authIndex,
            keyUsage,
            modelCosts,
            keyCost: modelCosts.reduce((sum, entry) => sum + entry.estimatedCost, 0),
          };
        }),
    [keys, customPricing, livePricing]
  );

  const toggleKey = (authIndex: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(authIndex)) next.delete(authIndex);
      else next.add(authIndex);
      return next;
    });
  };

  if (rows.length === 0) {
    return (
      <section className="py-6 text-center">
        <p className="text-sm text-[var(--text-muted)]">{t("noUsageData")}</p>
      </section>
    );
  }

  return (
    <section className="space-y-3">
      <h2 className="text-xs font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("usageByApiKey")}</h2>
      <div className="overflow-x-auto">
        <div className="min-w-[600px] border-t border-b border-[var(--surface-border)]">
          <table className="w-full text-sm">
          <thead className="sticky top-0 z-10 border-b border-[var(--surface-border)] bg-[var(--surface-base)]">
            <tr>
              <th className="p-2 text-left text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)] w-8"></th>
              <th className="p-2 text-left text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("keyName")}</th>
              {isAdmin && (
                <th className="p-2 text-left text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("username")}</th>
              )}
              <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("total")}</th>
              <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("success")}</th>
              <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("failed")}</th>
              <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("tokens")}</th>
              <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("estCostHeader")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ authIndex, keyUsage, modelCosts, keyCost }) => {
              const isExpanded = expandedKeys.has(authIndex);
              const hasModels = modelCosts.length > 0;

              return (
                <React.Fragment key={authIndex}>
                  <tr className="border-b border-[var(--surface-border)]">
                    <td className="p-2 text-[var(--text-muted)]">
                      {hasModels && (
                        <button
                          type="button"
                          aria-expanded={isExpanded}
                          aria-label={`${keyUsage.keyName} — ${t("model")}`}
                          onClick={() => toggleKey(authIndex)}
                          className="rounded p-1 text-xs hover:bg-[var(--surface-muted)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--accent)]"
                        >
                          <span aria-hidden="true">{isExpanded ? "\u25BC" : "\u25B6"}</span>
                        </button>
                      )}
                    </td>
                    <td className="p-2 font-mono text-xs text-[var(--text-primary)]">{keyUsage.keyName}</td>
                    {isAdmin && (
                      <td className="p-2 text-xs text-[var(--text-secondary)]">{keyUsage.username || "\u2014"}</td>
                    )}
                    <td className="p-2 text-right text-xs tabular-nums text-[var(--text-secondary)]">{keyUsage.totalRequests.toLocaleString()}</td>
                    <td className="p-2 text-right text-xs tabular-nums text-[var(--text-secondary)]">{keyUsage.successCount.toLocaleString()}</td>
                    <td className="p-2 text-right text-xs tabular-nums text-[var(--text-secondary)]">{keyUsage.failureCount.toLocaleString()}</td>
                    <td className="p-2 text-right text-xs tabular-nums text-[var(--text-secondary)]">{keyUsage.totalTokens.toLocaleString()}</td>
                    <td className="p-2 text-right text-xs font-medium tabular-nums text-emerald-700 dark:text-emerald-400">
                      {keyCost > 0 ? formatUSD(keyCost) : "\u2014"}
                    </td>
                  </tr>

                  {isExpanded && hasModels && (() => {
                    const hasCacheWrites = modelCosts.some((entry) => entry.cacheWriteTokens > 0);
                    return (
                    <tr>
                      <td colSpan={isAdmin ? 8 : 7} className="p-0 bg-[var(--surface-base)]">
                        <div className="p-3 pl-8">
                          <table className="w-full text-xs">
                            <thead className="border-b border-[var(--surface-border)]">
                              <tr>
                                <th className="p-2 text-left text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("model")}</th>
                                <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("requests")}</th>
                                <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("input")}</th>
                                <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("cached")}</th>
                                {hasCacheWrites && (
                                  <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("cacheWrite")}</th>
                                )}
                                <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("output")}</th>
                                <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("total")}</th>
                                <th className="p-2 text-right text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-muted)]">{t("estCostHeader")}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {modelCosts.map((entry) => (
                                <tr key={entry.model} className="border-b border-[var(--surface-border)]/40 last:border-0">
                                  <td className="p-2 text-left font-mono text-[11px] text-[var(--text-secondary)]">{entry.model}</td>
                                  <td className="p-2 text-right text-[var(--text-muted)]">{entry.requests.toLocaleString()}</td>
                                  <td className="p-2 text-right text-[var(--text-muted)]">{entry.inputTokens.toLocaleString()}</td>
                                  <td className="p-2 text-right text-[var(--text-muted)]">{entry.cachedTokens.toLocaleString()}</td>
                                  {hasCacheWrites && (
                                    <td className="p-2 text-right text-[var(--text-muted)]">{entry.cacheWriteTokens.toLocaleString()}</td>
                                  )}
                                  <td className="p-2 text-right text-[var(--text-muted)]">{entry.outputTokens.toLocaleString()}</td>
                                  <td className="p-2 text-right text-[var(--text-muted)]">{entry.totalTokens.toLocaleString()}</td>
                                  <td className="p-2 text-right tabular-nums text-emerald-700 dark:text-emerald-400">
                                    {entry.priced ? formatUSD(entry.estimatedCost) : "\u2014"}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </td>
                    </tr>
                    );
                  })()}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
        </div>
      </div>
    </section>
  );
}
