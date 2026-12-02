import { getManagementUrl } from "@/lib/management-url";
import type { QuotaGroup } from "@/lib/model-first-monitoring";
import { formatWindowLabel } from "@/lib/quota/labels";
import { WINDOW_SECONDS } from "@/lib/quota-window-classification";
import { parseApiCallBody, type ApiCallResponse } from "./types";

interface KimiUsageDetail {
  limit?: string;
  used?: string;
  remaining?: string;
  resetTime?: string;
}

interface KimiUsagesResponse {
  user?: {
    userId?: string;
    region?: string;
    membership?: { level?: string };
  };
  usage?: KimiUsageDetail;
  limits?: Array<{
    window?: { duration?: number; timeUnit?: string };
    detail?: KimiUsageDetail;
  }>;
}

const KIMI_UNIT_SECONDS = { MINUTE: 60, HOUR: 3600, DAY: 86_400 } as const;

/** Kimi reports window length as `{duration, timeUnit: "TIME_UNIT_MINUTE" | ...}`. */
function kimiWindowSeconds(duration: number, timeUnit: string): number | undefined {
  const unit = (Object.keys(KIMI_UNIT_SECONDS) as Array<keyof typeof KIMI_UNIT_SECONDS>).find((key) => timeUnit.endsWith(key));
  return duration > 0 && unit ? duration * KIMI_UNIT_SECONDS[unit] : undefined;
}

function parseKimiUsageDetail(detail: KimiUsageDetail): {
  remainingFraction: number;
  resetTime: string | null;
} {
  const limit = Number(detail.limit ?? 0);
  const remaining = Number(detail.remaining ?? 0);
  const remainingFraction =
    limit > 0 ? Math.max(0, Math.min(1, remaining / limit)) : 0;
  return {
    remainingFraction,
    resetTime: detail.resetTime ?? null,
  };
}

export async function fetchKimiQuota(
  authIndex: string
): Promise<QuotaGroup[] | { error: string }> {
  try {
    const response = await fetch(`${getManagementUrl()}/api-call`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.MANAGEMENT_API_KEY}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        auth_index: authIndex,
        method: "GET",
        url: "https://api.kimi.com/coding/v1/usages",
        header: {
          Authorization: "Bearer $TOKEN$",
        },
      }),
    });

    if (!response.ok) {
      await response.body?.cancel();
      return { error: `Management API call failed: ${response.status}` };
    }

    const apiCallResult = (await response.json()) as ApiCallResponse;
    const statusCode = Number(apiCallResult.status_code ?? apiCallResult.statusCode ?? 0);

    if (statusCode < 200 || statusCode >= 300) {
      let errorDetail = "";
      if (typeof apiCallResult.body === "string") {
        try {
          const errBody = JSON.parse(apiCallResult.body);
          errorDetail = errBody?.message || errBody?.error?.message || "";
        } catch { /* ignore */ }
      }
      if (statusCode === 401) {
        return { error: "Kimi token expired - re-authenticate in CLIProxyAPI" };
      }
      if (statusCode === 429) {
        return { error: `Kimi rate limited${errorDetail ? `: ${errorDetail}` : ""}` };
      }
      return { error: `Kimi API error: ${statusCode}${errorDetail ? ` - ${errorDetail}` : ""}` };
    }

    const body = parseApiCallBody(apiCallResult) as KimiUsagesResponse;

    if (!body || typeof body !== "object") {
      return { error: "Invalid Kimi usage response" };
    }

    const groups: QuotaGroup[] = [];

    // Weekly/main quota
    if (body.usage) {
      const { remainingFraction, resetTime } = parseKimiUsageDetail(body.usage);
      const limit = Number(body.usage.limit ?? 0);
      const used = Number(body.usage.used ?? 0);

      groups.push({
        id: "kimi-weekly",
        label: `Weekly Quota (${used}/${limit})`,
        windowSeconds: WINDOW_SECONDS.week,
        remainingFraction,
        resetTime,
        models: [
          {
            id: "kimi-weekly",
            displayName: `Weekly Quota (${used}/${limit})`,
            remainingFraction,
            resetTime,
          },
        ],
      });
    }

    // Rate limit windows (e.g. 5h sliding window)
    if (Array.isArray(body.limits)) {
      for (const entry of body.limits) {
        const detail = entry.detail;
        if (!detail) continue;

        const { remainingFraction, resetTime } = parseKimiUsageDetail(detail);
        const duration = entry.window?.duration ?? 0;
        const timeUnit = entry.window?.timeUnit ?? "";
        const windowSeconds = kimiWindowSeconds(duration, timeUnit);
        const label = windowSeconds ? formatWindowLabel(windowSeconds) : "Rate Limit";
        const used = Number(detail.used ?? 0);
        const limit = Number(detail.limit ?? 0);
        const displayLabel = `${label} (${used}/${limit})`;
        const id = `kimi-limit-${duration}${timeUnit}`.toLowerCase().replace(/[^a-z0-9]+/g, "-");

        groups.push({
          id,
          label: displayLabel,
          windowSeconds,
          remainingFraction,
          resetTime,
          models: [
            {
              id,
              displayName: displayLabel,
              remainingFraction,
              resetTime,
            },
          ],
        });
      }
    }

    if (groups.length === 0) {
      return { error: "No Kimi usage data available" };
    }

    return groups;
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}
