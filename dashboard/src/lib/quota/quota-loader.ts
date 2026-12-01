import { getManagementUrl } from "@/lib/management-url";
import { logger } from "@/lib/logger";
import { quotaCache, quotaAccountCache, CACHE_KEYS, CACHE_TTL } from "@/lib/cache";
import { processSingleton } from "@/lib/process-singleton";
import { z } from "zod";
import type { QuotaAccount, QuotaResponse } from "@/lib/model-first-monitoring";
import { customProviderUpstream, readQuota, type QuotaCredential } from "./providers/readers";
import type { AuthFile, AuthFilesResponse } from "./providers/types";

interface QuotaSubject extends QuotaCredential {
  /** Provider string reported back to the UI. */
  provider: string;
  email: string;
}

const CustomProvidersSchema = z.object({
  "openai-compatibility": z.array(z.object({
    name: z.string().optional(),
    disabled: z.boolean().optional(),
    "base-url": z.string().optional(),
    "api-key-entries": z.array(z.object({ "auth-index": z.string().optional() })).optional(),
  })).default([]),
});

function managementHeaders() {
  return { Authorization: `Bearer ${process.env.MANAGEMENT_API_KEY}` };
}

/** Custom provider keys whose base URL has a quota reader; others have no usage source and are left out. */
async function fetchCustomProviderSubjects(): Promise<QuotaSubject[]> {
  const response = await fetch(`${getManagementUrl()}/openai-compatibility`, {
    headers: managementHeaders(),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    logger.warn({ status: response.status }, "Failed to fetch custom providers for quota");
    return [];
  }
  const parsed = CustomProvidersSchema.safeParse(await response.json());
  if (!parsed.success) {
    logger.warn({ issues: parsed.error.issues }, "Unexpected custom provider list shape");
    return [];
  }
  const entries = parsed.data["openai-compatibility"];
  return entries.flatMap((entry) => {
    const upstream = !entry.disabled && entry["base-url"] ? customProviderUpstream(entry["base-url"]) : null;
    if (!upstream) return [];
    const keys = entry["api-key-entries"] ?? [];
    return keys.flatMap((key, i) => {
      const authIndex = key["auth-index"];
      if (!authIndex) return [];
      const name = entry.name ?? upstream;
      return [{ authIndex, upstream, provider: upstream, email: keys.length > 1 ? `${name} #${i + 1}` : name }];
    });
  });
}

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

function authFileSubject(account: AuthFile): QuotaSubject {
  const authIndex = String(account.auth_index);
  const email = [account.email, account.label, account.name, account.id].find(isMeaningfulDisplayValue)?.trim()
    ?? `${account.provider}-${authIndex}`;
  const declared = account.provider.toLowerCase();
  const inferred = declared === "unknown" ? inferProviderFromAuthFile(account) : null;
  return { authIndex, upstream: inferred ?? declared, provider: inferred ?? account.provider, email, authFile: account };
}

async function fetchSubjectQuota(subject: QuotaSubject, bust: boolean): Promise<QuotaAccount> {
  const identity = { auth_index: subject.authIndex, provider: subject.provider, email: subject.email };
  const cacheKey = `${CACHE_KEYS.quotaAccount(subject.authIndex)}:${subject.upstream}:${subject.email}`;
  if (!bust) {
    const cached = quotaAccountCache.get(cacheKey) as QuotaAccount | null;
    if (cached) return cached;
  }
  const reading = readQuota(subject);
  if (!reading) return { ...identity, supported: false };
  const account: QuotaAccount = { ...identity, supported: true, ...(await reading) };
  if (!account.error) quotaAccountCache.set(cacheKey, account, CACHE_TTL.QUOTA_ACCOUNT);
  return account;
}

async function fetchFreshQuota(bust: boolean): Promise<{ ok: true; data: QuotaResponse } | { ok: false; status: number; error: string }> {
  try {
    const [authFilesResponse, customSubjects] = await Promise.all([
      fetch(`${getManagementUrl()}/auth-files`, { headers: managementHeaders(), signal: AbortSignal.timeout(30_000) }),
      // A custom provider outage must not hide OAuth quota.
      fetchCustomProviderSubjects().catch((error: unknown) => {
        logger.warn({ err: error }, "Failed to load custom providers for quota");
        return [];
      }),
    ]);
    if (!authFilesResponse.ok) {
      await authFilesResponse.body?.cancel();
      logger.error({ status: authFilesResponse.status }, "Failed to fetch auth files");
      return { ok: false, status: 502, error: "Failed to fetch auth files" };
    }
    const authFiles = ((await authFilesResponse.json()) as AuthFilesResponse).files
      .filter((file) => !file.disabled && file.status !== "disabled");
    const subjects = [...authFiles.map(authFileSubject), ...customSubjects];

    const results = await Promise.allSettled(subjects.map((subject) => fetchSubjectQuota(subject, bust)));
    const accounts: QuotaAccount[] = results.map((result) =>
      result.status === "fulfilled"
        ? result.value
        : {
            auth_index: "unknown",
            provider: "unknown",
            email: "unknown",
            supported: true,
            error: result.reason instanceof Error ? result.reason.message : "Promise rejected",
          });

    const response: QuotaResponse = { accounts, generatedAt: new Date().toISOString() };
    quotaCache.set("quota:all", response, CACHE_TTL.QUOTA);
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
