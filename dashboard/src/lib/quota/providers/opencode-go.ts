import { z } from "zod";
import { getManagementUrl } from "@/lib/management-url";
import type { QuotaGroup } from "@/lib/model-first-monitoring";
import { WINDOW_SECONDS } from "@/lib/quota-window-classification";
import { parseApiCallBody, type ApiCallResponse } from "./types";

const WindowSchema = z.object({
  status: z.string().optional(),
  percent: z.number(),
  resetsAt: z.string().optional(),
});

const UsageSchema = z.object({
  usage: z.object({ rolling: WindowSchema, weekly: WindowSchema, monthly: WindowSchema }).partial(),
});

const OPENCODE_GO_WINDOWS = [
  { key: "rolling", label: "5h Window", windowSeconds: WINDOW_SECONDS.fiveHours },
  { key: "weekly", label: "Weekly Quota", windowSeconds: WINDOW_SECONDS.week },
  { key: "monthly", label: "Monthly Quota", windowSeconds: WINDOW_SECONDS.month },
] as const;

export async function fetchOpenCodeGoQuota(authIndex: string): Promise<QuotaGroup[] | { error: string }> {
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
        url: "https://opencode.ai/zen/go/v1/usage",
        header: { Authorization: "Bearer $TOKEN$" },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { error: `Management API call failed: ${response.status}` };
    }

    const result = (await response.json()) as ApiCallResponse;
    const statusCode = Number(result.status_code ?? result.statusCode ?? 0);
    // OpenCode answers 401 both for a bad key and for a key without an active Go plan.
    if (statusCode === 401 || statusCode === 403) return { error: "OpenCode Go key invalid or has no active Go plan" };
    if (statusCode < 200 || statusCode >= 300) return { error: `OpenCode Go API error: ${statusCode}` };

    const parsed = UsageSchema.safeParse(parseApiCallBody(result));
    if (!parsed.success) return { error: "Invalid OpenCode Go usage response" };
    const groups: QuotaGroup[] = [];
    for (const { key, label, windowSeconds } of OPENCODE_GO_WINDOWS) {
      const window = parsed.data.usage[key];
      if (!window) continue;
      const remainingFraction = window.status === "rate-limited" ? 0 : Math.max(0, Math.min(1, 1 - window.percent / 100));
      const resetTime = window.resetsAt ?? null;
      const id = `opencode-go-${key}`;
      groups.push({
        id,
        label,
        windowSeconds,
        remainingFraction,
        resetTime,
        models: [{ id, displayName: label, remainingFraction, resetTime }],
      });
    }
    return groups.length > 0 ? groups : { error: "No OpenCode Go usage data available" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Unknown error" };
  }
}
