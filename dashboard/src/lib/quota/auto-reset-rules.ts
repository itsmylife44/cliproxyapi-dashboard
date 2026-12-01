import { normalizeFraction, type QuotaAccount, type QuotaGroup } from "@/lib/model-first-monitoring";
import { isShortTermQuotaWindow } from "@/lib/quota-window-classification";
import { headlineQuotaWindows } from "@/lib/quota/headline";

export const AUTO_RESET_COOLDOWN_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface AutoResetRule {
  enabled: boolean;
  /** Start each window as soon as it resets, so it never idles unused. */
  prime: boolean;
  shortTermThresholdPct: number;
  longTermThresholdPct: number;
  minShortTermHoursLeft: number;
  minLongTermDaysLeft: number;
  lastResetAt?: string | null;
  lastStatus?: string | null;
}

export type AutoResetRulePatch = Pick<
  AutoResetRule,
  | "enabled"
  | "prime"
  | "shortTermThresholdPct"
  | "longTermThresholdPct"
  | "minShortTermHoursLeft"
  | "minLongTermDaysLeft"
>;

export type AutoResetRulesMap = Record<string, AutoResetRule>;

export interface ResetGrantInfo {
  id: string;
  label: string;
  resetsLeft: number;
  usableNow: boolean;
  program: "cedar_ember" | "juniper_tide";
  expiresAt?: string | null;
}

export interface AutoResetCreditSummary {
  supported: boolean;
  provider: "codex" | "claude" | "unsupported";
  availableCount: number | null;
  grants: ResetGrantInfo[];
  nearestExpiresAt?: string | null;
  error?: string;
}

export interface ExecuteResetResult {
  ok: boolean;
  provider: "codex" | "claude" | "unsupported";
  status: string;
  message: string;
  remainingCredits?: number | null;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function normalizeAutoResetRule(input: Partial<AutoResetRule> | null | undefined): AutoResetRule {
  return {
    enabled: input?.enabled === true,
    prime: input?.prime === true,
    shortTermThresholdPct: clampInt(input?.shortTermThresholdPct, 0, 100, 0),
    longTermThresholdPct: clampInt(input?.longTermThresholdPct, 0, 100, 0),
    minShortTermHoursLeft: clampInt(input?.minShortTermHoursLeft, 0, 24, 0),
    minLongTermDaysLeft: clampInt(input?.minLongTermDaysLeft, 0, 7, 0),
    lastResetAt: typeof input?.lastResetAt === "string" ? input.lastResetAt : null,
    lastStatus: typeof input?.lastStatus === "string" ? input.lastStatus : null,
  };
}

export function normalizeAutoResetProvider(provider: string | undefined | null): "codex" | "claude" | "unsupported" {
  const p = (provider ?? "").trim().toLowerCase();
  if (p === "codex" || p === "openai") return "codex";
  if (p === "claude" || p === "anthropic") return "claude";
  return "unsupported";
}

export function isAutoResetSupportedProvider(provider: string | undefined | null): boolean {
  return normalizeAutoResetProvider(provider) !== "unsupported";
}

export interface AutoResetWindows {
  shortTermPct: number | null;
  longTermPct: number | null;
  shortTermHoursLeft?: number | null;
  longTermDaysLeft?: number | null;
}

function remainingTimeInUnits(resetTime: string | null | undefined, nowMs: number, unitMs: number): number | null {
  if (!resetTime) return null;
  const resetMs = Date.parse(resetTime);
  return Number.isFinite(resetMs) ? Math.max(0, (resetMs - nowMs) / unitMs) : null;
}

export function extractAccountWindowPercentages(
  account: QuotaAccount,
  nowMs = Date.now()
): AutoResetWindows {
  if (!account.groups?.length) {
    return { shortTermPct: null, longTermPct: null, shortTermHoursLeft: null, longTermDaysLeft: null };
  }
  const groups = headlineQuotaWindows(account.groups);
  let shortTermPct: number | null = null;
  let longTermPct: number | null = null;
  let shortTermHoursLeft: number | null = null;
  let longTermDaysLeft: number | null = null;

  for (const group of groups) {
    const score = normalizeFraction(group.remainingFraction);
    if (score === null) continue;
    const pct = Math.round(score * 100);
    if (isShortTermQuotaWindow(group)) {
      shortTermPct = shortTermPct === null ? pct : Math.min(shortTermPct, pct);
      const hours = remainingTimeInUnits(group.resetTime, nowMs, HOUR_MS);
      if (hours !== null) {
        shortTermHoursLeft = shortTermHoursLeft === null ? hours : Math.max(shortTermHoursLeft, hours);
      }
    } else {
      longTermPct = longTermPct === null ? pct : Math.min(longTermPct, pct);
      const days = remainingTimeInUnits(group.resetTime, nowMs, DAY_MS);
      if (days !== null) {
        longTermDaysLeft = longTermDaysLeft === null ? days : Math.max(longTermDaysLeft, days);
      }
    }
  }

  return { shortTermPct, longTermPct, shortTermHoursLeft, longTermDaysLeft };
}

export function shouldTriggerAutoReset(
  rule: AutoResetRule,
  windows: AutoResetWindows,
  nowMs = Date.now()
): boolean {
  if (!rule.enabled) return false;
  if (rule.lastResetAt) {
    const lastMs = Date.parse(rule.lastResetAt);
    if (Number.isFinite(lastMs) && nowMs - lastMs < AUTO_RESET_COOLDOWN_MS) {
      return false;
    }
  }
  const { shortTermPct, longTermPct, shortTermHoursLeft, longTermDaysLeft } = windows;
  if (shortTermPct === null && longTermPct === null) return false;
  return (
    windowMeetsRule(shortTermPct, shortTermHoursLeft, rule.shortTermThresholdPct, rule.minShortTermHoursLeft) &&
    windowMeetsRule(longTermPct, longTermDaysLeft, rule.longTermThresholdPct, rule.minLongTermDaysLeft)
  );
}

/**
 * A window the account did not report passes only while its conditions are unconfigured (0%, no
 * time minimum). Upstream can omit a window it still enforces, and redeeming on the other window
 * alone would burn a credit; single-window accounts keep working with that section left at 0.
 */
function windowMeetsRule(pct: number | null, timeLeft: number | null | undefined, maxPct: number, minTimeLeft: number): boolean {
  if (pct === null) return maxPct === 0 && minTimeLeft === 0;
  if (pct > maxPct) return false;
  return minTimeLeft === 0 || (timeLeft != null && timeLeft >= minTimeLeft);
}

export function primeableWindows(account: QuotaAccount): QuotaGroup[] {
  if (!account.supported || account.error) return [];
  return headlineQuotaWindows(account.groups ?? []).filter(({ windowSeconds }) =>
    windowSeconds !== undefined && Number.isFinite(windowSeconds) && windowSeconds > 0
  );
}
