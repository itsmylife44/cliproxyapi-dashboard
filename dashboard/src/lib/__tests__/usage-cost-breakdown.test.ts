import { describe, expect, it } from "vitest";

import { buildCostBreakdown, formatRate, type UsageKey, type UsageModelTotals } from "../usage-cost-breakdown";
import type { ModelPrice } from "../model-pricing";

const PRICING: Record<string, ModelPrice> = {
  "test-included": {
    displayName: "Test Included",
    inputPer1M: 1.5,
    outputPer1M: 6,
    cacheReadPer1M: 0.15,
    cacheAccounting: "included",
    provider: "TestOpenAI",
  },
  "test-separate": {
    displayName: "Test Separate",
    inputPer1M: 3,
    outputPer1M: 15,
    cacheReadPer1M: 0.3,
    provider: "TestAnthropic",
  },
  "test-no-cache-rate": {
    displayName: "Test No Cache Rate",
    inputPer1M: 2,
    outputPer1M: 8,
    provider: "TestOther",
  },
  "test-tiered": {
    displayName: "Test Tiered",
    inputPer1M: 2,
    outputPer1M: 10,
    cacheReadPer1M: 0.2,
    cacheAccounting: "included",
    longContext: {
      thresholdTokens: 200_000,
      inputPer1M: 4,
      cacheReadPer1M: 0.5,
      outputPer1M: 20,
    },
    peak: {
      weekdaysUtc: [1, 2, 3, 4, 5],
      hoursUtc: [[1, 4]],
      inputPer1M: 3,
      cacheReadPer1M: 0.3,
      outputPer1M: 15,
    },
    provider: "TestTiered",
  },
};

function totals(partial: Partial<UsageModelTotals>): UsageModelTotals {
  return {
    totalRequests: 0,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    longContextInputTokens: 0,
    longContextOutputTokens: 0,
    longContextCachedTokens: 0,
    peakInputTokens: 0,
    peakOutputTokens: 0,
    peakCachedTokens: 0,
    ...partial,
  };
}

function key(models: Record<string, UsageModelTotals>): UsageKey {
  return { keyName: "k", totalRequests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, models };
}

function onlyRow<T>(rows: T[]): T {
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (!row) throw new Error("expected one row");
  return row;
}

function rowCost(row: { inputTokens: number; cachedTokens: number; outputTokens: number; inputPer1M: number; outputPer1M: number; cacheReadPer1M: number | undefined }) {
  return (
    (row.inputTokens / 1e6) * row.inputPer1M +
    (row.cachedTokens / 1e6) * (row.cacheReadPer1M ?? row.inputPer1M) +
    (row.outputTokens / 1e6) * row.outputPer1M
  );
}

describe("buildCostBreakdown", () => {
  it("shows uncached input and cached tokens separately for an 'included' model", () => {
    const keys = {
      a: key({ "test-included": totals({ inputTokens: 10_000_000, cachedTokens: 8_000_000, outputTokens: 100_000, totalRequests: 3 }) }),
      b: key({ "test-included": totals({ inputTokens: 8_200_000, cachedTokens: 7_000_000, outputTokens: 50_000, totalRequests: 2 }) }),
    };
    const row = onlyRow(buildCostBreakdown(keys, PRICING));

    expect(row.model).toBe("test-included");
    expect(row.priced).toBe(true);
    expect(row.inputTokens).toBe(3_200_000);
    expect(row.cachedTokens).toBe(15_000_000);
    expect(row.cacheReadPer1M).toBe(0.15);
    expect(row.requests).toBe(5);
    expect(row.estimatedCost).toBeCloseTo(rowCost(row), 10);
    // 3.2M*1.5 + 15M*0.15 + 0.15M*6
    expect(row.estimatedCost).toBeCloseTo(4.8 + 2.25 + 0.9, 10);
  });

  it("clamps to billed tokens when cached exceeds input for an 'included' model", () => {
    const keys = { a: key({ "test-included": totals({ inputTokens: 100, cachedTokens: 500 }) }) };
    const row = onlyRow(buildCostBreakdown(keys, PRICING));
    expect(row.inputTokens).toBe(0);
    // Only the cached tokens that fit inside input are billed, so show those.
    expect(row.cachedTokens).toBe(100);
    expect(row.estimatedCost).toBeCloseTo(rowCost(row), 10);
  });

  it("keeps summed input and shows cached tokens for a 'separate' model", () => {
    const keys = {
      a: key({ "test-separate": totals({ inputTokens: 1_000_000, cachedTokens: 4_000_000, outputTokens: 200_000 }) }),
      b: key({ "test-separate": totals({ inputTokens: 500_000, cachedTokens: 1_000_000, outputTokens: 100_000 }) }),
    };
    const row = onlyRow(buildCostBreakdown(keys, PRICING));

    expect(row.inputTokens).toBe(1_500_000);
    expect(row.cachedTokens).toBe(5_000_000);
    expect(row.cacheReadPer1M).toBe(0.3);
    expect(row.estimatedCost).toBeCloseTo(rowCost(row), 10);
    // 1.5M*3 + 5M*0.3 + 0.3M*15
    expect(row.estimatedCost).toBeCloseTo(4.5 + 1.5 + 4.5, 10);
  });

  it("leaves cacheReadPer1M undefined when the price has no cache-read rate", () => {
    const keys = { a: key({ "test-no-cache-rate": totals({ inputTokens: 1_000, outputTokens: 1_000 }) }) };
    const row = onlyRow(buildCostBreakdown(keys, PRICING));
    expect(row.cacheReadPer1M).toBeUndefined();
    expect(row.cachedTokens).toBe(0);
  });

  it("bills 5m (1.25x) and 1h (2x) cache write tokens separately", () => {
    const keys = {
      a: key({
        "test-separate": totals({
          inputTokens: 1_000_000,
          cachedTokens: 0,
          cacheWriteTokens: 1_500_000,
          cacheWrite1hTokens: 500_000,
          outputTokens: 0,
        }),
      }),
    };
    const row = onlyRow(buildCostBreakdown(keys, PRICING));
    expect(row.cacheWriteTokens).toBe(1_500_000);
    // 1M*3 (input) + 1M*(3*1.25) (5m write) + 0.5M*(3*2) (1h write) = 3 + 3.75 + 3 = 9.75
    expect(row.estimatedCost).toBeCloseTo(9.75, 10);
    expect(row.costBreakdown.input).toBeCloseTo(3, 10);
    expect(row.costBreakdown.cached).toBeCloseTo(0, 10);
    expect(row.costBreakdown.cacheWrite).toBeCloseTo(6.75, 10);
    expect(row.costBreakdown.output).toBeCloseTo(0, 10);
    expect(row.costBreakdown.total).toBeCloseTo(row.estimatedCost, 10);
  });

  it("attributes distinct input, cached, cacheWrite, and output costs across standard, long-context, and peak tiers", () => {
    // Total tokens include standard + longContext + peak subsets (as returned by /api/usage/history).
    // Standard:     input=2M (cached=1M => uncached=1M), output=0.5M, cacheWrite=0.4M (1h=0.1M)
    // Long-context: input=3M (cached=2M => uncached=1M), output=0.4M
    // Peak:         input=1.5M (cached=0.5M => uncached=1M), output=0.2M
    const keys = {
      a: key({
        "test-tiered": totals({
          inputTokens: 6_500_000,
          cachedTokens: 3_500_000,
          outputTokens: 1_100_000,
          cacheWriteTokens: 400_000,
          cacheWrite1hTokens: 100_000,
          longContextInputTokens: 3_000_000,
          longContextCachedTokens: 2_000_000,
          longContextOutputTokens: 400_000,
          peakInputTokens: 1_500_000,
          peakCachedTokens: 500_000,
          peakOutputTokens: 200_000,
        }),
      }),
    };
    const row = onlyRow(buildCostBreakdown(keys, PRICING));

    // input:      1M*2 (std) + 1M*4 (long) + 1M*3 (peak) = 9.0
    // cached:     1M*0.2 (std) + 2M*0.5 (long) + 0.5M*0.3 (peak) = 1.35
    // cacheWrite: 0.3M*(2*1.25) + 0.1M*(2*2) = 0.75 + 0.4 = 1.15
    // output:     0.5M*10 (std) + 0.4M*20 (long) + 0.2M*15 (peak) = 16.0
    expect(row.costBreakdown.input).toBeCloseTo(9.0, 10);
    expect(row.costBreakdown.cached).toBeCloseTo(1.35, 10);
    expect(row.costBreakdown.cacheWrite).toBeCloseTo(1.15, 10);
    expect(row.costBreakdown.output).toBeCloseTo(16.0, 10);
    expect(row.costBreakdown.total).toBeCloseTo(27.5, 10);
    expect(row.estimatedCost).toBeCloseTo(row.costBreakdown.total, 10);
  });

  it("shows raw input and cached totals for unpriced models", () => {
    const keys = { a: key({ "totally-unknown-model-xyz": totals({ inputTokens: 1_000, cachedTokens: 400, outputTokens: 10 }) }) };
    const row = onlyRow(buildCostBreakdown(keys, PRICING));
    expect(row.priced).toBe(false);
    expect(row.inputTokens).toBe(1_000);
    expect(row.cachedTokens).toBe(400);
    expect(row.cacheReadPer1M).toBeUndefined();
    expect(row.estimatedCost).toBe(0);
  });
});

describe("formatRate", () => {
  it("shows three values when a cache-read rate is defined", () => {
    expect(formatRate({ inputPer1M: 1.5, cacheReadPer1M: 0.15, outputPer1M: 6 })).toBe("1.5/0.15/6");
  });

  it("shows two values when no cache-read rate is defined", () => {
    expect(formatRate({ inputPer1M: 2, cacheReadPer1M: undefined, outputPer1M: 8 })).toBe("2/8");
  });
});
