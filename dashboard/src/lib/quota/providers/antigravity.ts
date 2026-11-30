import { getManagementUrl } from "@/lib/management-url";
import {
  ANTIGRAVITY_QUOTA_ENDPOINTS,
  ANTIGRAVITY_SUMMARY_ENDPOINTS,
  ANTIGRAVITY_USER_AGENT,
  enrichModelFirstGroup,
  normalizeFraction,
  type QuotaGroup,
} from "@/lib/model-first-monitoring";
import { formatWindowLabel, slugifyLabel } from "@/lib/quota/labels";
import { WINDOW_SECONDS } from "@/lib/quota-window-classification";
import type { ApiCallResponse } from "./types";

interface AntigravityModel {
  displayName?: string;
  quotaInfo?: {
    remainingFraction?: number | null;
    resetTime: string | null;
  };
}

interface AntigravityResponse {
  models: Record<string, AntigravityModel>;
}

const MODEL_GROUPS = {
  "Claude/GPT": ["claude", "gpt"],
  "Gemini 3 Pro": ["gemini-3-pro"],
  "Gemini 2.5 Flash": ["gemini-2.5-flash"],
  "Gemini 3 Flash": ["gemini-3-flash"],
  "Gemini 2.5 Pro": ["gemini-2.5-pro"],
  Other: [],
} as const;

function categorizeModel(modelId: string): string {
  const lowerModelId = modelId.toLowerCase();
  
  for (const [groupName, identifiers] of Object.entries(MODEL_GROUPS)) {
    if (groupName === "Other") continue;
    if (identifiers.some((id) => lowerModelId.includes(id))) {
      return groupName;
    }
  }
  
  return "Other";
}

function groupAntigravityModels(
  models: Record<string, AntigravityModel>
): QuotaGroup[] {
  const groups: Record<
    string,
    {
      id: string;
      label: string;
      models: Array<{
        id: string;
        displayName: string;
        remainingFraction: number | null;
        resetTime: string | null;
      }>;
    }
  > = {};

  for (const [modelId, modelData] of Object.entries(models)) {
    if (!modelData.quotaInfo) continue;

    const groupName = categorizeModel(modelId);
    
    if (!groups[groupName]) {
      groups[groupName] = {
        id: groupName.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        label: groupName,
        models: [],
      };
    }

    groups[groupName].models.push({
      id: modelId,
      displayName: modelData.displayName?.trim() || modelId,
      remainingFraction: normalizeFraction(modelData.quotaInfo.remainingFraction),
      resetTime: modelData.quotaInfo.resetTime,
    });
  }

  const groupOrder = Object.keys(MODEL_GROUPS);

  return Object.values(groups)
    .map((group) => {
      const sortedModels = [...group.models].sort((left, right) => {
        const resetLeft = left.resetTime ? Date.parse(left.resetTime) : Number.POSITIVE_INFINITY;
        const resetRight = right.resetTime ? Date.parse(right.resetTime) : Number.POSITIVE_INFINITY;
        if (resetLeft !== resetRight) return resetLeft - resetRight;
        return left.displayName.localeCompare(right.displayName);
      });

      return enrichModelFirstGroup({
        ...group,
        remainingFraction: 1,
        resetTime: null,
        models: sortedModels,
      });
    })
    .sort((left, right) => {
      const orderLeft = groupOrder.indexOf(left.label);
      const orderRight = groupOrder.indexOf(right.label);
      const normalizedLeft = orderLeft === -1 ? Number.MAX_SAFE_INTEGER : orderLeft;
      const normalizedRight = orderRight === -1 ? Number.MAX_SAFE_INTEGER : orderRight;
      if (normalizedLeft !== normalizedRight) return normalizedLeft - normalizedRight;
      return left.label.localeCompare(right.label);
    });
}

function parseAntigravityPayload(payload: unknown): Record<string, AntigravityModel> | null {
  if (!payload || typeof payload !== "object") return null;
  const typed = payload as AntigravityResponse;
  if (!typed.models || typeof typed.models !== "object") return null;
  return typed.models;
}

interface AntigravityQuotaBucket {
  bucketId?: string;
  window?: string;
  remainingFraction?: number | null;
  resetTime?: string | null;
}

interface AntigravityQuotaSummary {
  groups?: Array<{
    displayName?: string;
    buckets?: AntigravityQuotaBucket[];
  }>;
}

// Output order: shared Gemini, then Claude/GPT.
const ANTIGRAVITY_FAMILY_LABELS = {
  gemini: "Gemini",
  "claude-gpt": "Claude/GPT",
} as const;
type AntigravityFamily = keyof typeof ANTIGRAVITY_FAMILY_LABELS;
const ANTIGRAVITY_FAMILY_MODELS: Record<AntigravityFamily, string[]> = {
  gemini: ["gemini"],
  "claude-gpt": ["claude", "gpt"],
};

function antigravityFamily(bucketId: string | undefined, displayName: string): AntigravityFamily | null {
  const id = bucketId?.toLowerCase();
  if (id) {
    if (id.startsWith("gemini-argon")) return null;
    if (id.startsWith("gemini")) return "gemini";
    if (id.startsWith("3p")) return "claude-gpt";
    return null;
  }
  const name = displayName.toLowerCase();
  if (name.includes("argon")) return null;
  if (name.includes("gemini")) return "gemini";
  if (name.includes("claude") || name.includes("gpt")) return "claude-gpt";
  return null;
}

function parseAntigravitySummary(payload: unknown): QuotaGroup[] | null {
  if (!payload || typeof payload !== "object") return null;
  const summary = payload as AntigravityQuotaSummary;
  if (!Array.isArray(summary.groups)) return null;

  const groups = new Map<string, QuotaGroup>();
  for (const family of summary.groups) {
    if (!Array.isArray(family.buckets)) continue;

    for (const bucket of family.buckets) {
      const familyId = antigravityFamily(bucket.bucketId, family.displayName ?? "");
      const window = (bucket.window ?? bucket.bucketId ?? "").toLowerCase();
      const period = window.includes("week") ? "weekly" : /5h|five.hour/.test(window) ? "5h" : null;
      if (!familyId || !period) continue;

      const groupId = `${familyId}-${period}`;
      const resetTime = typeof bucket.resetTime === "string" && Number.isFinite(Date.parse(bucket.resetTime))
        ? bucket.resetTime : null;
      // Protobuf JSON omits zero values, so an exhausted bucket arrives without remainingFraction.
      const remaining = bucket.remainingFraction === undefined && resetTime ? 0 : bucket.remainingFraction;
      groups.set(groupId, {
        id: groupId,
        label: `${ANTIGRAVITY_FAMILY_LABELS[familyId]} · ${period === "weekly" ? "Weekly" : "5-hour"}`,
        // Only the shared Gemini windows count toward headline capacity.
        ...(familyId === "gemini" ? {} : { scope: { id: familyId, label: ANTIGRAVITY_FAMILY_LABELS[familyId] } }),
        usageModels: ANTIGRAVITY_FAMILY_MODELS[familyId],
        windowSeconds: period === "weekly" ? WINDOW_SECONDS.week : WINDOW_SECONDS.fiveHours,
        remainingFraction: typeof remaining === "number" && Number.isFinite(remaining) && remaining >= 0 && remaining <= 1
          ? remaining : null,
        resetTime,
        models: [],
      });
    }
  }

  const ordered = Object.keys(ANTIGRAVITY_FAMILY_LABELS)
    .flatMap((family) => [`${family}-weekly`, `${family}-5h`])
    .flatMap((id) => { const group = groups.get(id); return group ? [group] : []; });
  return ordered.length > 0 ? ordered : null;
}

interface AntigravityLoadCodeAssistResponse {
  cloudaicompanionProject?: string;
}

interface AntigravityQuotaSnapshot {
  groups: QuotaGroup[];
  snapshotFetchedAt: string;
  snapshotSource: string;
}

export async function fetchAntigravityProjectId(authIndex: string): Promise<string | null> {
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
        method: "POST",
        url: "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:loadCodeAssist",
        header: {
          Authorization: "Bearer $TOKEN$",
          "Content-Type": "application/json",
          "User-Agent": ANTIGRAVITY_USER_AGENT,
        },
        data: JSON.stringify({
          metadata: {
            ideType: "ANTIGRAVITY",
          },
        }),
      }),
    });

    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }

    const apiCallResult = (await response.json()) as ApiCallResponse | AntigravityLoadCodeAssistResponse;
    let parsedBody: unknown = apiCallResult;

    if ("status_code" in apiCallResult || "statusCode" in apiCallResult) {
      const statusCode = Number(apiCallResult.status_code ?? apiCallResult.statusCode ?? 0);
      if (statusCode < 200 || statusCode >= 300) {
        return null;
      }

      parsedBody = apiCallResult.body;
      if (typeof parsedBody === "string") {
        try {
          parsedBody = JSON.parse(parsedBody);
        } catch {
          return null;
        }
      }
    }

    if (!parsedBody || typeof parsedBody !== "object") {
      return null;
    }

    const payload = parsedBody as AntigravityLoadCodeAssistResponse;
    return typeof payload.cloudaicompanionProject === "string" && payload.cloudaicompanionProject.trim().length > 0
      ? payload.cloudaicompanionProject.trim()
      : null;
  } catch {
    return null;
  }
}

interface AntigravityPayloadResult<T> {
  data: T;
  snapshotFetchedAt: string;
  snapshotSource: string;
}

async function fetchAntigravityPayload<T>(
  authIndex: string,
  projectId: string | null,
  endpoints: readonly string[],
  parsePayload: (payload: unknown) => T | null,
  timeoutMs = 30_000,
  // A valid response that fails this keeps the loop going; the first valid one is the fallback.
  isComplete: (data: T) => boolean = () => true
): Promise<AntigravityPayloadResult<T> | { error: string }> {
  const payload = JSON.stringify(projectId ? { project: projectId } : {});
  let lastError = "No Antigravity quota endpoints responded";
  let fallback: AntigravityPayloadResult<T> | null = null;

  for (const endpoint of endpoints) {
    try {
      const response = await fetch(`${getManagementUrl()}/api-call`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${process.env.MANAGEMENT_API_KEY}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(timeoutMs),
        body: JSON.stringify({
          auth_index: authIndex,
          method: "POST",
          url: endpoint,
          header: {
            Authorization: "Bearer $TOKEN$",
            "Content-Type": "application/json",
            "User-Agent": ANTIGRAVITY_USER_AGENT,
          },
          data: payload,
        }),
      });

      if (!response.ok) {
        await response.body?.cancel();
        lastError = `API call failed: ${response.status}`;
        continue;
      }

      const apiCallResult = (await response.json()) as ApiCallResponse | AntigravityResponse;
      let parsedPayload: unknown = apiCallResult;

      if ("status_code" in apiCallResult || "statusCode" in apiCallResult) {
        const statusCode = Number(apiCallResult.status_code ?? apiCallResult.statusCode ?? 0);
        if (statusCode < 200 || statusCode >= 300) {
          // Parse error body for more context
          let errorDetail = "";
          if (typeof apiCallResult.body === "string") {
            try {
              const errBody = JSON.parse(apiCallResult.body);
              errorDetail = errBody?.error?.message || errBody?.error?.status || "";
            } catch { /* ignore */ }
          }
          
          if (statusCode === 403) {
            if (errorDetail.toLowerCase().includes("validation_required") || errorDetail.toLowerCase().includes("verify")) {
              return fallback ?? { error: "Google account requires verification - visit accounts.google.com" };
            }
            lastError = `Antigravity access denied${errorDetail ? `: ${errorDetail}` : ""}`;
            return fallback ?? { error: lastError };
          }
          if (statusCode === 429) {
            lastError = `Antigravity rate limited${errorDetail ? `: ${errorDetail}` : " - quota exhausted"}`;
            continue; // Try next endpoint
          }
          if (statusCode >= 500) {
            lastError = `Antigravity server error: ${statusCode}`;
            continue; // Try next endpoint
          }
          lastError = `Antigravity API error: ${statusCode}${errorDetail ? ` - ${errorDetail}` : ""}`;
          return fallback ?? { error: lastError };
        }

        parsedPayload = apiCallResult.body;
        if (typeof parsedPayload === "string") {
          try {
            parsedPayload = JSON.parse(parsedPayload);
          } catch {
            lastError = "Invalid provider response body";
            continue;
          }
        }
      }

      const data = parsePayload(parsedPayload);
      if (data === null) {
        lastError = "Invalid Antigravity quota payload";
        continue;
      }

      const result = { data, snapshotFetchedAt: new Date().toISOString(), snapshotSource: endpoint };
      if (isComplete(data)) return result;
      fallback ??= result;
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Unknown error";
    }
  }

  return fallback ?? { error: lastError };
}

export async function fetchAntigravityModels(authIndex: string, projectId: string | null, timeoutMs?: number) {
  const result = await fetchAntigravityPayload(authIndex, projectId, ANTIGRAVITY_QUOTA_ENDPOINTS, parseAntigravityPayload, timeoutMs);
  return "error" in result ? result : {
    groups: groupAntigravityModels(result.data),
    snapshotFetchedAt: result.snapshotFetchedAt,
    snapshotSource: result.snapshotSource,
  };
}

export async function fetchAntigravityQuota(authIndex: string): Promise<AntigravityQuotaSnapshot | { error: string }> {
  const projectId = await fetchAntigravityProjectId(authIndex);
  // Some endpoints answer with only the Claude/GPT group; keep looking for the shared Gemini windows.
  const summary = await fetchAntigravityPayload(authIndex, projectId, ANTIGRAVITY_SUMMARY_ENDPOINTS, parseAntigravitySummary,
    undefined, (groups) => groups.some((group) => !group.scope));
  if ("error" in summary) return summary;

  return {
    groups: summary.data,
    snapshotFetchedAt: summary.snapshotFetchedAt,
    snapshotSource: summary.snapshotSource,
  };
}
