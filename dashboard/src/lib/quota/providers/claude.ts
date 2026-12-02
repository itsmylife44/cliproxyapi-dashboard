import { getManagementUrl } from "@/lib/management-url";
import { logger } from "@/lib/logger";
import type { QuotaGroup } from "@/lib/model-first-monitoring";
import { slugifyLabel } from "@/lib/quota/labels";
import { WINDOW_SECONDS } from "@/lib/quota-window-classification";
import { parseApiCallBody, type ApiCallResponse } from "./types";

interface ClaudeUsageWindow {
  utilization?: number;
  resets_at?: string | null;
}

interface ClaudeUsageLimitScopeModel {
  id?: string | null;
  display_name?: string | null;
}

/**
 * Anthropic models per-model weekly buckets as entries in `limits[]`. The flat
 * `seven_day_*` keys are `null` on newer responses, so the `weekly_scoped`
 * entries are the only place a per-model limit (e.g. Fable) is reported.
 */
interface ClaudeUsageLimit {
  kind?: string;
  group?: string;
  percent?: number;
  severity?: string;
  is_active?: boolean;
  resets_at?: string | null;
  scope?: { model?: ClaudeUsageLimitScopeModel };
}

interface ClaudeOAuthUsageResponse {
  five_hour?: ClaudeUsageWindow;
  seven_day?: ClaudeUsageWindow;
  seven_day_sonnet?: ClaudeUsageWindow;
  seven_day_opus?: ClaudeUsageWindow;
  limits?: ClaudeUsageLimit[];
  extra_usage?: {
    is_enabled?: boolean;
    utilization?: number;
    monthly_limit?: number;
    used_credits?: number;
  };
}

function getHeaderValue(
  headers: Record<string, string[] | string> | undefined,
  key: string
): string | null {
  if (!headers) return null;

  const entry = Object.entries(headers).find(
    ([headerKey]) => headerKey.toLowerCase() === key.toLowerCase()
  );

  if (!entry) return null;

  const value = entry[1];
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }

  return value ?? null;
}

function toFraction(remaining: string | null, limit: string | null): number {
  const remainingNum = remaining ? Number(remaining) : Number.NaN;
  const limitNum = limit ? Number(limit) : Number.NaN;

  if (!Number.isFinite(remainingNum) || !Number.isFinite(limitNum) || limitNum <= 0) {
    return 0;
  }

  return Math.max(0, Math.min(1, remainingNum / limitNum));
}

const USAGE_MAX_RETRIES = 2;
const USAGE_RETRY_DELAY_MS = 1000;

async function callClaudeUsageEndpoint(
  authIndex: string
): Promise<ApiCallResponse | null> {
  const body = JSON.stringify({
    auth_index: authIndex,
    method: "GET",
    url: "https://api.anthropic.com/api/oauth/usage",
    header: {
      Authorization: "Bearer $TOKEN$",
      Accept: "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "oauth-2025-04-20",
      "User-Agent": "claude-cli/1.0.83 (external, cli)",
    },
  });

  for (let attempt = 0; attempt <= USAGE_MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, USAGE_RETRY_DELAY_MS));
    }

    const res = await fetch(`${getManagementUrl()}/api-call`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.MANAGEMENT_API_KEY}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(30_000),
      body,
    });

    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }

    const result = (await res.json()) as ApiCallResponse;
    const statusCode = Number(result.status_code ?? result.statusCode ?? 0);

    if (statusCode !== 429) {
      return result;
    }

    logger.warn({ authIndex, attempt }, "Claude OAuth usage endpoint returned 429, retrying");
  }

  logger.warn({ authIndex }, "Claude OAuth usage endpoint persistently 429, falling back to messages endpoint");
  return null;
}

function humanizeLimitKind(value: string): string {
  const words = value.split(/[^a-z0-9]+/i).filter(Boolean);
  if (words.length === 0) return "Limit";
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

/**
 * Map Anthropic's unified rate-limit status to the severity vocabulary used by
 * the `limits[]` response, so both quota paths render identically.
 */
function severityFromUnifiedStatus(status: string | null | undefined): string | undefined {
  switch (status?.trim().toLowerCase()) {
    case "rejected":
      return "critical";
    case "allowed_warning":
      return "warning";
    default:
      return undefined;
  }
}

/**
 * Build quota groups from Anthropic's `limits[]` array, preferred over the flat
 * `seven_day_*` keys because the latter no longer carry per-model buckets.
 * `weekly_scoped` entries name their model via `scope.model.display_name`, so a
 * newly scoped model needs no dashboard change.
 */
function buildClaudeLimitGroups(limits: ClaudeUsageLimit[] | undefined): QuotaGroup[] {
  if (!Array.isArray(limits)) return [];

  const groups: QuotaGroup[] = [];
  const seenIds = new Set<string>();

  for (const limit of limits) {
    if (!limit || typeof limit !== "object") continue;
    if (typeof limit.percent !== "number" || !Number.isFinite(limit.percent)) continue;

    const remainingFraction = Math.max(0, Math.min(1, 1 - limit.percent / 100));
    const resetTime = limit.resets_at ?? null;
    const scopedModelName =
      limit.scope?.model?.display_name?.trim() || limit.scope?.model?.id?.trim() || null;

    let id: string;
    let label: string;
    let scope: QuotaGroup["scope"];

    let windowSeconds: number | undefined = WINDOW_SECONDS.week;
    if (limit.kind === "session" || limit.group === "session") {
      id = "five-hour";
      label = "5h Session";
      windowSeconds = WINDOW_SECONDS.fiveHours;
    } else if (limit.kind === "weekly_all") {
      id = "seven-day";
      label = "7d Weekly";
    } else if (scopedModelName) {
      const slug = slugifyLabel(scopedModelName);
      id = `seven-day-${slug}`;
      label = `7d ${scopedModelName}`;
      scope = { id: slug, label: scopedModelName };
    } else {
      const fallbackKind = limit.kind ?? limit.group ?? "limit";
      const slug = slugifyLabel(fallbackKind);
      id = `limit-${slug}`;
      label = humanizeLimitKind(fallbackKind);
      windowSeconds = undefined;
      if (fallbackKind.toLowerCase().includes("scoped")) {
        scope = { id: slug, label };
      }
    }

    if (seenIds.has(id)) continue;
    seenIds.add(id);

    groups.push({
      id,
      label,
      ...(scope ? { scope } : {}),
      windowSeconds,
      remainingFraction,
      resetTime,
      severity: typeof limit.severity === "string" ? limit.severity : undefined,
      isActive: limit.is_active === true,
      models: [{ id, displayName: label, remainingFraction, resetTime }],
    });
  }

  return groups;
}

export async function fetchClaudeQuota(
  authIndex: string
): Promise<QuotaGroup[] | { error: string }> {
  try {
    const usageResult = await callClaudeUsageEndpoint(authIndex);
    const usageStatusCode = usageResult
      ? Number(usageResult.status_code ?? usageResult.statusCode ?? 0)
      : 0;

    if (usageResult && usageStatusCode >= 200 && usageStatusCode < 300) {
      const usageBody = parseApiCallBody(usageResult);
      if (typeof usageBody === "object" && usageBody !== null) {
        const usageData = usageBody as ClaudeOAuthUsageResponse;
        const usageGroups: QuotaGroup[] = [];

        const pushUsageGroup = (
          id: string,
          label: string,
          windowSeconds: number,
          window: ClaudeUsageWindow | undefined,
          scope?: QuotaGroup["scope"]
        ) => {
          // `limits[]` entries take precedence for the windows they cover.
          if (usageGroups.some((group) => group.id === id)) return;
          if (window?.utilization === undefined || window.utilization === null) {
            return;
          }

          const remainingFraction = Math.max(
            0,
            Math.min(1, 1 - window.utilization / 100)
          );

          usageGroups.push({
            id,
            label,
            ...(scope ? { scope } : {}),
            windowSeconds,
            remainingFraction,
            resetTime: window.resets_at ?? null,
            models: [
              {
                id,
                displayName: label,
                remainingFraction,
                resetTime: window.resets_at ?? null,
              },
            ],
          });
        };

        // `limits[]` carries per-model buckets; the flat keys still supply the
        // shared windows for responses that omit them.
        usageGroups.push(...buildClaudeLimitGroups(usageData.limits));

        pushUsageGroup("five-hour", "5h Session", WINDOW_SECONDS.fiveHours, usageData.five_hour);
        pushUsageGroup("seven-day", "7d Weekly", WINDOW_SECONDS.week, usageData.seven_day);
        pushUsageGroup("seven-day-sonnet", "7d Sonnet", WINDOW_SECONDS.week, usageData.seven_day_sonnet, { id: "sonnet", label: "Sonnet" });
        pushUsageGroup("seven-day-opus", "7d Opus", WINDOW_SECONDS.week, usageData.seven_day_opus, { id: "opus", label: "Opus" });

        if (
          usageData.extra_usage?.is_enabled &&
          usageData.extra_usage.utilization !== undefined &&
          usageData.extra_usage.utilization !== null
        ) {
          const remainingFraction = Math.max(
            0,
            Math.min(1, 1 - usageData.extra_usage.utilization / 100)
          );

          // Paid overage, not a rate window: scoped so it never counts toward capacity.
          usageGroups.push({
            id: "extra-usage",
            label: "Extra Usage",
            scope: { id: "extra-usage", label: "Extra Usage" },
            remainingFraction,
            resetTime: null,
            models: [
              {
                id: "extra-usage",
                displayName: "Extra Usage",
                remainingFraction,
                resetTime: null,
              },
            ],
          });
        }

        if (usageGroups.length > 0) {
          return usageGroups;
        }
      }
    }

    const response = await fetch(`${getManagementUrl()}/api-call`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.MANAGEMENT_API_KEY}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        auth_index: authIndex,
        method: "POST",
        url: "https://api.anthropic.com/v1/messages",
        header: {
          Authorization: "Bearer $TOKEN$",
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
          "anthropic-dangerous-direct-browser-access": "true",
          "Content-Type": "application/json",
          "User-Agent": "claude-cli/1.0.83 (external, cli)",
        },
        data: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 1,
          messages: [{ role: "user", content: "1" }],
        }),
      }),
    });

    if (!response.ok) {
      await response.body?.cancel();
      return { error: `Management API call failed: ${response.status}` };
    }

    const apiCallResult = (await response.json()) as ApiCallResponse;
    const statusCode = Number(apiCallResult.status_code ?? apiCallResult.statusCode ?? 0);

    if (statusCode < 200 || statusCode >= 300) {
      // Parse error body for more context
      let errorDetail = "";
      if (typeof apiCallResult.body === "string") {
        try {
          const errBody = JSON.parse(apiCallResult.body);
          errorDetail = errBody?.error?.message || "";
        } catch { /* ignore parse errors */ }
      }
      if (statusCode === 401) {
        return { error: "Claude OAuth token expired - re-authenticate in CLIProxyAPI" };
      }
      if (statusCode === 403) {
        if (errorDetail.toLowerCase().includes("verify")) {
          return { error: "Claude account requires verification - check email or console.anthropic.com" };
        }
        return { error: `Claude access denied${errorDetail ? `: ${errorDetail}` : ""}` };
      }
      if (statusCode === 429) {
        if (errorDetail.toLowerCase().includes("extra usage")) {
          return { error: "Claude rate limited - extra usage required for long context" };
        }
        return { error: `Claude rate limited${errorDetail ? `: ${errorDetail}` : " - try again later"}` };
      }
      return { error: `Claude API error: ${statusCode}${errorDetail ? ` - ${errorDetail}` : ""}` };
    }

    const headers = apiCallResult.header ?? apiCallResult.headers;

    // Try new unified rate limit headers first (Anthropic-Ratelimit-Unified-*)
    const unified5hUtilization = getHeaderValue(headers, "anthropic-ratelimit-unified-5h-utilization");
    const unified5hReset = getHeaderValue(headers, "anthropic-ratelimit-unified-5h-reset");
    const unified7dUtilization = getHeaderValue(headers, "anthropic-ratelimit-unified-7d-utilization");
    const unified7dReset = getHeaderValue(headers, "anthropic-ratelimit-unified-7d-reset");
    const unified7dSonnetUtilization = getHeaderValue(headers, "anthropic-ratelimit-unified-7d_sonnet-utilization");
    const unified7dSonnetReset = getHeaderValue(headers, "anthropic-ratelimit-unified-7d_sonnet-reset");
    // CLIProxyAPI models `7d_oi` as the Fable-scoped weekly bucket, alongside
    // the shared 5h/7d windows.
    const unified7dOiUtilization = getHeaderValue(headers, "anthropic-ratelimit-unified-7d_oi-utilization");
    const unified7dOiReset = getHeaderValue(headers, "anthropic-ratelimit-unified-7d_oi-reset");

    if (unified5hUtilization || unified7dUtilization || unified7dOiUtilization) {
      const unifiedGroups: QuotaGroup[] = [];

      const pushUnifiedGroup = (
        id: string,
        label: string,
        utilization: string | null,
        resetEpoch: string | null,
        windowSeconds: number,
        status?: string | null,
        scope?: QuotaGroup["scope"]
      ) => {
        if (!utilization) return;
        const util = parseFloat(utilization);
        if (isNaN(util)) return;

        const remainingFraction = Math.max(0, Math.min(1, 1 - util));
        const resetTime = resetEpoch
          ? new Date(Number(resetEpoch) * 1000).toISOString()
          : null;

        unifiedGroups.push({
          id,
          label,
          ...(scope ? { scope } : {}),
          windowSeconds,
          remainingFraction,
          resetTime,
          severity: severityFromUnifiedStatus(status),
          models: [{ id, displayName: label, remainingFraction, resetTime }],
        });
      };

      pushUnifiedGroup(
        "five-hour",
        "5h Session",
        unified5hUtilization,
        unified5hReset,
        WINDOW_SECONDS.fiveHours,
        getHeaderValue(headers, "anthropic-ratelimit-unified-5h-status")
      );
      pushUnifiedGroup(
        "seven-day",
        "7d Weekly",
        unified7dUtilization,
        unified7dReset,
        WINDOW_SECONDS.week,
        getHeaderValue(headers, "anthropic-ratelimit-unified-7d-status")
      );
      pushUnifiedGroup(
        "seven-day-sonnet",
        "7d Sonnet",
        unified7dSonnetUtilization,
        unified7dSonnetReset,
        WINDOW_SECONDS.week,
        undefined,
        { id: "sonnet", label: "Sonnet" }
      );
      pushUnifiedGroup(
        "seven-day-oi",
        "7d Fable",
        unified7dOiUtilization,
        unified7dOiReset,
        WINDOW_SECONDS.week,
        getHeaderValue(headers, "anthropic-ratelimit-unified-7d_oi-status"),
        { id: "fable", label: "Fable" }
      );

      if (unifiedGroups.length > 0) {
        return unifiedGroups;
      }
    }

    // Fallback to legacy per-resource rate limit headers
    const requestRemaining = getHeaderValue(headers, "anthropic-ratelimit-requests-remaining");
    const requestLimit = getHeaderValue(headers, "anthropic-ratelimit-requests-limit");
    const requestReset = getHeaderValue(headers, "anthropic-ratelimit-requests-reset");

    const inputRemaining = getHeaderValue(headers, "anthropic-ratelimit-input-tokens-remaining");
    const inputLimit = getHeaderValue(headers, "anthropic-ratelimit-input-tokens-limit");
    const inputReset = getHeaderValue(headers, "anthropic-ratelimit-input-tokens-reset");

    const outputRemaining = getHeaderValue(headers, "anthropic-ratelimit-output-tokens-remaining");
    const outputLimit = getHeaderValue(headers, "anthropic-ratelimit-output-tokens-limit");
    const outputReset = getHeaderValue(headers, "anthropic-ratelimit-output-tokens-reset");

    if (!requestLimit && !inputLimit && !outputLimit) {
      return { error: "No Claude quota headers found" };
    }

    const groups: QuotaGroup[] = [
      {
        id: "requests",
        label: "Requests",
        remainingFraction: toFraction(requestRemaining, requestLimit),
        resetTime: requestReset,
        models: [
          {
            id: "requests",
            displayName: "Requests",
            remainingFraction: toFraction(requestRemaining, requestLimit),
            resetTime: requestReset,
          },
        ],
      },
      {
        id: "input-tokens",
        label: "Input Tokens",
        remainingFraction: toFraction(inputRemaining, inputLimit),
        resetTime: inputReset,
        models: [
          {
            id: "input-tokens",
            displayName: "Input Tokens",
            remainingFraction: toFraction(inputRemaining, inputLimit),
            resetTime: inputReset,
          },
        ],
      },
      {
        id: "output-tokens",
        label: "Output Tokens",
        remainingFraction: toFraction(outputRemaining, outputLimit),
        resetTime: outputReset,
        models: [
          {
            id: "output-tokens",
            displayName: "Output Tokens",
            remainingFraction: toFraction(outputRemaining, outputLimit),
            resetTime: outputReset,
          },
        ],
      },
    ].filter((group) => group.remainingFraction > 0 || group.resetTime !== null);

    if (groups.length === 0) {
      return { error: "Claude quota headers unavailable" };
    }

    return groups;
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}
