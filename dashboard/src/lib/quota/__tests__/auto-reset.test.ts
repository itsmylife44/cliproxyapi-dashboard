import { describe, expect, it } from "vitest";
import type { QuotaAccount } from "@/lib/model-first-monitoring";
import {
  extractAccountWindowPercentages,
  normalizeAutoResetProvider,
  shouldTriggerAutoReset,
  type AutoResetRule,
} from "../auto-reset-rules";

describe("quota auto-reset threshold logic", () => {
  const baseRule: AutoResetRule = {
    enabled: true,
    prime: false,
    shortTermThresholdPct: 0,
    longTermThresholdPct: 0,
    minShortTermHoursLeft: 0,
    minLongTermDaysLeft: 0,
    lastResetAt: null,
    lastStatus: null,
  };

  it("identifies Codex and Claude as supported providers", () => {
    expect(normalizeAutoResetProvider("codex")).toBe("codex");
    expect(normalizeAutoResetProvider("Claude")).toBe("claude");
    expect(normalizeAutoResetProvider("antigravity")).toBe("unsupported");
  });

  it("extracts short-term and long-term percentages and remaining reset time", () => {
    const now = Date.UTC(2026, 10, 18, 0, 0, 0);
    const resetInThreeHours = new Date(now + 3 * 3_600_000).toISOString();
    const resetInFourDays = new Date(now + 4 * 86_400_000).toISOString();
    const account: QuotaAccount = {
      auth_index: "a1",
      provider: "codex",
      supported: true,
      groups: [
        { id: "five-hour", label: "5-hour", windowSeconds: 18000, remainingFraction: 0.14, resetTime: resetInThreeHours, models: [] },
        { id: "weekly", label: "Weekly", windowSeconds: 604800, remainingFraction: 0.0, resetTime: resetInFourDays, models: [] },
      ],
    };
    expect(extractAccountWindowPercentages(account, now)).toEqual({
      shortTermPct: 14,
      longTermPct: 0,
      shortTermHoursLeft: 3,
      longTermDaysLeft: 4,
    });
  });

  it("respects percentage thresholds, minimum time left, single-window accounts, and cooldown", () => {
    expect(shouldTriggerAutoReset(baseRule, { shortTermPct: 0, longTermPct: 0, shortTermHoursLeft: 4, longTermDaysLeft: 0.5 }, 1_000_000)).toBe(true);
    expect(shouldTriggerAutoReset(baseRule, { shortTermPct: 0, longTermPct: 45, shortTermHoursLeft: 4, longTermDaysLeft: 5 }, 1_000_000)).toBe(false);
    expect(
      shouldTriggerAutoReset({ ...baseRule, longTermThresholdPct: 100 }, { shortTermPct: 0, longTermPct: 45, shortTermHoursLeft: 4, longTermDaysLeft: 5 }, 1_000_000)
    ).toBe(true);

    expect(
      shouldTriggerAutoReset({ ...baseRule, minShortTermHoursLeft: 3 }, { shortTermPct: 0, longTermPct: 0, shortTermHoursLeft: 2, longTermDaysLeft: 4 }, 1_000_000)
    ).toBe(false);
    expect(
      shouldTriggerAutoReset({ ...baseRule, minShortTermHoursLeft: 3 }, { shortTermPct: 0, longTermPct: 0, shortTermHoursLeft: 3.5, longTermDaysLeft: 4 }, 1_000_000)
    ).toBe(true);

    expect(
      shouldTriggerAutoReset({ ...baseRule, minLongTermDaysLeft: 2 }, { shortTermPct: 0, longTermPct: 0, longTermDaysLeft: 1.5 }, 1_000_000)
    ).toBe(false);
    expect(
      shouldTriggerAutoReset({ ...baseRule, minLongTermDaysLeft: 2 }, { shortTermPct: 0, longTermPct: 0, longTermDaysLeft: 3 }, 1_000_000)
    ).toBe(true);

    // A window the account did not report passes only while its section is left unconfigured
    expect(shouldTriggerAutoReset(baseRule, { shortTermPct: null, longTermPct: 0 }, 1_000_000)).toBe(true);
    expect(shouldTriggerAutoReset(baseRule, { shortTermPct: 0, longTermPct: null }, 1_000_000)).toBe(true);
    expect(shouldTriggerAutoReset(baseRule, { shortTermPct: null, longTermPct: null }, 1_000_000)).toBe(false);
    const dualWindowRule = { ...baseRule, shortTermThresholdPct: 10, longTermThresholdPct: 50 };
    expect(shouldTriggerAutoReset(dualWindowRule, { shortTermPct: null, longTermPct: 0 }, 1_000_000)).toBe(false);
    expect(shouldTriggerAutoReset(dualWindowRule, { shortTermPct: 0, longTermPct: null }, 1_000_000)).toBe(false);
    expect(shouldTriggerAutoReset({ ...baseRule, minLongTermDaysLeft: 2 }, { shortTermPct: 0, longTermPct: null }, 1_000_000)).toBe(false);

    const recentReset = new Date(900_000).toISOString();
    expect(
      shouldTriggerAutoReset({ ...baseRule, lastResetAt: recentReset }, { shortTermPct: 0, longTermPct: 0, longTermDaysLeft: 5 }, 1_000_000)
    ).toBe(false);
  });
});
