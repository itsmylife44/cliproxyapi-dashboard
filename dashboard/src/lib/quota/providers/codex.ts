import { getManagementUrl } from "@/lib/management-url";
import type { QuotaGroup } from "@/lib/model-first-monitoring";
import { parseCodexQuota, type CodexWhamUsageResponse } from "@/lib/quota/codex";
import type { ApiCallResponse, AuthFile } from "./types";

/** Returns the ChatGPT workspace id of a Codex auth file, or undefined when it has none. */
export function codexAccountId(account: AuthFile): string | undefined {
  // The management API response is untrusted JSON, so check the shape at runtime.
  const idToken: unknown = account.id_token;
  if (!idToken || typeof idToken !== "object") return undefined;
  const accountId: unknown = (idToken as Record<string, unknown>).chatgpt_account_id;
  if (typeof accountId !== "string") return undefined;
  return accountId.trim() || undefined;
}

export async function fetchCodexQuota(
  authIndex: string,
  accountId?: string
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
        url: "https://chatgpt.com/backend-api/wham/usage",
        header: {
          Authorization: "Bearer $TOKEN$",
          "User-Agent": "codex-cli/1.0.0",
          // Picks the same workspace CLIProxyAPI's Codex executor uses, for accounts in several workspaces.
          ...(accountId ? { "Chatgpt-Account-Id": accountId } : {}),
        },
      }),
    });

    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 502) {
        return { error: "Cannot reach chatgpt.com - check network connectivity (502 Bad Gateway)" };
      }
      return { error: `Management API call failed: ${response.status}` };
    }

    const apiCallResult = (await response.json()) as ApiCallResponse | CodexWhamUsageResponse;

    let parsedBody: unknown;

    if (
      typeof apiCallResult === "object" &&
      apiCallResult !== null &&
      ("status_code" in apiCallResult || "statusCode" in apiCallResult)
    ) {
      const typedResult = apiCallResult as ApiCallResponse;
      const statusCode = Number(typedResult.status_code ?? typedResult.statusCode ?? 0);
      if (statusCode < 200 || statusCode >= 300) {
        // Parse error body for more context
        let errorDetail = "";
        if (typeof typedResult.body === "string") {
          try {
            const errBody = JSON.parse(typedResult.body);
            errorDetail = errBody?.detail || errBody?.error?.message || "";
          } catch { /* ignore parse errors */ }
        }
        if (statusCode === 401) {
          return { error: "Codex OAuth token expired - re-authenticate in CLIProxyAPI" };
        }
        if (statusCode === 403) {
          return { error: `Codex access denied${errorDetail ? `: ${errorDetail}` : " - account may need verification"}` };
        }
        if (statusCode === 429) {
          return { error: "Codex rate limited - quota exceeded" };
        }
        return { error: `Codex API error: ${statusCode}${errorDetail ? ` - ${errorDetail}` : ""}` };
      }

      if (typeof typedResult.body === "string") {
        try {
          parsedBody = JSON.parse(typedResult.body);
        } catch {
          return { error: "Invalid provider response body" };
        }
      } else {
        parsedBody = typedResult.body;
      }
    } else {
      parsedBody = apiCallResult;
    }

    const data = parsedBody as CodexWhamUsageResponse;
    const groups = parseCodexQuota(data);

    if (groups.length === 0) {
      return { error: "No Codex quota windows found" };
    }

    return groups;
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}
