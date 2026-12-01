import { getManagementUrl } from "@/lib/management-url";
import { logger } from "@/lib/logger";
import { quotaCache, quotaAccountCache, CACHE_KEYS, CACHE_TTL } from "@/lib/cache";
import { processSingleton } from "@/lib/process-singleton";
import {
  isModelFirstProvider,
  type QuotaAccount,
  type QuotaResponse,
} from "@/lib/model-first-monitoring";
import { fetchAntigravityModels, fetchAntigravityProjectId, fetchAntigravityQuota } from "./providers/antigravity";
import { codexAccountId, fetchCodexQuota } from "./providers/codex";
import { fetchKimiQuota } from "./providers/kimi";
import { fetchCopilotQuota } from "./providers/copilot";
import { fetchClaudeQuota } from "./providers/claude";
import type { AuthFile, AuthFilesResponse } from "./providers/types";

function isMeaningfulDisplayValue(value: string | undefined): value is string {
  if (typeof value !== "string") {
    return false;
  }

  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    return false;
  }

  return normalized !== "unknown" && normalized !== "n/a" && normalized !== "none";
}

function inferProviderFromAuthFile(account: AuthFile): string | null {
  const candidates = [account.id, account.name, account.path, account.label]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.toLowerCase());

  for (const candidate of candidates) {
    if (candidate.includes("claude-")) return "claude";
    if (candidate.includes("codex-")) return "codex";
    if (candidate.includes("gemini-cli") || candidate.includes("gemini-")) return "gemini-cli";
    if (candidate.includes("antigravity-")) return "antigravity";
    // kimi.ai first: "kimi-" also matches "kimi-ai-" (upstream kimi.go resolves the same way)
    if (candidate.includes("kimi-ai") || candidate.includes("kimi.ai")) return "kimi-ai";
    if (candidate.includes("kimi-")) return "kimi";
    if (candidate.includes("github-copilot") || candidate.includes("copilot-")) return "copilot";
    if (candidate.includes("github-")) return "github";
  }

  return null;
}

async function fetchFreshQuota(bust: boolean): Promise<{ ok: true; data: QuotaResponse } | { ok: false; status: number; error: string }> {
  const CACHE_KEY = "quota:all";

  try {
    const authFilesResponse = await fetch(
      `${getManagementUrl()}/auth-files`,
      {
        headers: {
          Authorization: `Bearer ${process.env.MANAGEMENT_API_KEY}`,
        },
        signal: AbortSignal.timeout(30_000),
      }
    );

    if (!authFilesResponse.ok) {
      await authFilesResponse.body?.cancel();
      logger.error(
        { status: authFilesResponse.status },
        "Failed to fetch auth files"
      );
      return { ok: false, status: 502, error: "Failed to fetch auth files" };
    }

    const authFilesData =
      (await authFilesResponse.json()) as AuthFilesResponse;

    const activeAccounts = authFilesData.files.filter(
      (file) => !file.disabled && file.status !== "disabled"
    );

    const fetchSingleAccountQuota = async (account: AuthFile): Promise<QuotaAccount> => {
      const authIndex = String(account.auth_index);
      const displayEmail =
        isMeaningfulDisplayValue(account.email)
          ? account.email.trim()
          : isMeaningfulDisplayValue(account.label)
            ? account.label.trim()
            : isMeaningfulDisplayValue(account.name)
              ? account.name.trim()
              : isMeaningfulDisplayValue(account.id)
                ? account.id.trim()
              : `${account.provider}-${authIndex}`;

      const declaredProviderNorm = account.provider.toLowerCase();
      const inferredProvider =
        declaredProviderNorm === "unknown" ? inferProviderFromAuthFile(account) : null;
      const providerNorm = inferredProvider ?? declaredProviderNorm;
      const providerForResponse = inferredProvider ?? account.provider;

      const accountCacheKey = `${CACHE_KEYS.quotaAccount(authIndex)}:${providerNorm}:${displayEmail}`;
      if (!bust) {
        const cachedAccount = quotaAccountCache.get(accountCacheKey) as QuotaAccount | null;
        if (cachedAccount) {
          return cachedAccount;
        }
      }

      let computed: QuotaAccount;

      if (providerNorm === "claude") {
        const result = await fetchClaudeQuota(authIndex);

        if ("error" in result) {
          const normalizedError = result.error.toLowerCase();
          const needsReauth =
            normalizedError.includes("401") ||
            normalizedError.includes("invalid bearer token") ||
            normalizedError.includes("invalid authorization");

          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            error: needsReauth
              ? "Claude OAuth token needs re-authentication (provider returned 401)"
              : result.error,
          };
        } else {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            groups: result,
          };
        }
      } else if (providerNorm === "antigravity") {
        const result = await fetchAntigravityQuota(authIndex);

        if ("error" in result) {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            monitorMode: "window-based",
            error: result.error,
          };
        } else {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            monitorMode: "window-based",
            snapshotFetchedAt: result.snapshotFetchedAt,
            snapshotSource: result.snapshotSource,
            groups: result.groups,
          };
        }
      } else if (isModelFirstProvider(providerNorm)) {
        const projectId = await fetchAntigravityProjectId(authIndex);
        const result = await fetchAntigravityModels(authIndex, projectId);

        if ("error" in result) {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            error: result.error,
          };
        } else {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            monitorMode: "model-first",
            snapshotFetchedAt: result.snapshotFetchedAt,
            snapshotSource: result.snapshotSource,
            groups: result.groups,
          };
        }
      } else if (providerNorm === "codex") {
        const result = await fetchCodexQuota(authIndex, codexAccountId(account));

        if ("error" in result) {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            error: result.error,
          };
        } else {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            groups: result,
          };
        }
      } else if (providerNorm === "kimi") {
        const result = await fetchKimiQuota(authIndex);

        if ("error" in result) {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            error: result.error,
          };
        } else {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            groups: result,
          };
        }
      } else if (providerNorm === "github" || providerNorm === "github-copilot" || providerNorm === "copilot") {
        const result = await fetchCopilotQuota(authIndex);

        if ("error" in result) {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            error: result.error,
          };
        } else {
          computed = {
            auth_index: authIndex,
            provider: providerForResponse,
            email: displayEmail,
            supported: true,
            groups: result,
          };
        }
      } else {
        computed = {
          auth_index: authIndex,
          provider: providerForResponse,
          email: displayEmail,
          supported: false,
        };
      }

      if (!computed.error) {
        quotaAccountCache.set(accountCacheKey, computed, CACHE_TTL.QUOTA_ACCOUNT);
      }
      return computed;
    };

    const quotaPromises: Promise<QuotaAccount>[] = activeAccounts.map(fetchSingleAccountQuota);

    const results = await Promise.allSettled(quotaPromises);

    const accounts: QuotaAccount[] = results.map((result) => {
      if (result.status === "fulfilled") {
        return result.value;
      }

      return {
        auth_index: "unknown",
        provider: "unknown",
        email: "unknown",
        supported: true,
        error: result.reason instanceof Error
          ? result.reason.message
          : "Promise rejected",
      };
    });

    const response: QuotaResponse = {
      accounts,
      generatedAt: new Date().toISOString(),
    };

    quotaCache.set(CACHE_KEY, response, CACHE_TTL.QUOTA);
    quotaCache.set("quota:previous", response, CACHE_TTL.QUOTA_PREVIOUS);

    return { ok: true, data: response };
  } catch (error) {
    logger.error({ err: error }, "Failed to fetch quota data");
    return { ok: false, status: 500, error: "Failed to fetch quota data" };
  }
}

type QuotaLoadResult = { ok: true; data: QuotaResponse } | { ok: false; status: number; error: string };

const inflightQuotaRefresh = processSingleton(
  "quota-refresh-inflight",
  (): Record<"normal" | "bust", Promise<QuotaLoadResult> | null> => ({ normal: null, bust: null })
);

export function refreshQuotaData(bust = false): Promise<QuotaLoadResult> {
  const key = bust ? "bust" : "normal";
  if (!inflightQuotaRefresh[key]) {
    inflightQuotaRefresh[key] = fetchFreshQuota(bust).finally(() => {
      inflightQuotaRefresh[key] = null;
    });
  }
  return inflightQuotaRefresh[key]!;
}

/** In-process quota loader for background tasks (avoids loopback HTTP). */
export async function getQuotaData(bust = false): Promise<QuotaResponse | null> {
  if (!process.env.MANAGEMENT_API_KEY) return null;
  if (!bust) {
    const cached = quotaCache.get("quota:all") as QuotaResponse | null;
    if (cached) return cached;
  }
  const result = await refreshQuotaData(bust);
  return result.ok ? result.data : null;
}
