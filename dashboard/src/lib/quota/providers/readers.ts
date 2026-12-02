import type { QuotaAccount, QuotaGroup } from "@/lib/model-first-monitoring";
import { fetchAntigravityModels, fetchAntigravityProjectId, fetchAntigravityQuota } from "./antigravity";
import { fetchClaudeQuota } from "./claude";
import { codexAccountId, fetchCodexQuota } from "./codex";
import { fetchCopilotQuota } from "./copilot";
import { fetchKimiQuota } from "./kimi";
import { fetchOpenCodeGoQuota } from "./opencode-go";
import type { AuthFile } from "./types";

/** A credential CLIProxyAPI can call upstream with, from an OAuth auth file or a custom provider key. */
export interface QuotaCredential {
  authIndex: string;
  /** Canonical upstream id that selects the reader. */
  upstream: string;
  authFile?: AuthFile;
}

/** The quota part of a QuotaAccount; identity fields are added by the loader. */
export type QuotaReading = Pick<QuotaAccount, "error" | "groups" | "monitorMode" | "snapshotFetchedAt" | "snapshotSource">;

type QuotaReader = (credential: QuotaCredential) => Promise<QuotaReading>;

const toReading = (result: QuotaGroup[] | { error: string }): QuotaReading =>
  Array.isArray(result) ? { groups: result } : { error: result.error };

const readClaude: QuotaReader = async ({ authIndex }) => {
  const reading = toReading(await fetchClaudeQuota(authIndex));
  const error = reading.error?.toLowerCase();
  const needsReauth = error !== undefined &&
    (error.includes("401") || error.includes("invalid bearer token") || error.includes("invalid authorization"));
  return needsReauth ? { error: "Claude OAuth token needs re-authentication (provider returned 401)" } : reading;
};

const readAntigravity: QuotaReader = async ({ authIndex }) => {
  const result = await fetchAntigravityQuota(authIndex);
  return "error" in result
    ? { monitorMode: "window-based", error: result.error }
    : { monitorMode: "window-based", ...result };
};

const readGemini: QuotaReader = async ({ authIndex }) => {
  const result = await fetchAntigravityModels(authIndex, await fetchAntigravityProjectId(authIndex));
  return "error" in result ? { error: result.error } : { monitorMode: "model-first", ...result };
};

const readCopilot: QuotaReader = async ({ authIndex }) => toReading(await fetchCopilotQuota(authIndex));

const QUOTA_READERS: Record<string, QuotaReader> = {
  claude: readClaude,
  antigravity: readAntigravity,
  "gemini-cli": readGemini,
  gemini: readGemini,
  codex: async ({ authIndex, authFile }) =>
    toReading(await fetchCodexQuota(authIndex, authFile ? codexAccountId(authFile) : undefined)),
  kimi: async ({ authIndex }) => toReading(await fetchKimiQuota(authIndex)),
  github: readCopilot,
  "github-copilot": readCopilot,
  copilot: readCopilot,
  "opencode-go": async ({ authIndex }) => toReading(await fetchOpenCodeGoQuota(authIndex)),
};

/** Custom provider base-URL hosts whose upstream has a reader; the provider name is user-chosen, the host is not. */
const CUSTOM_PROVIDER_UPSTREAMS: Record<string, string> = {
  "opencode.ai": "opencode-go",
};

export function customProviderUpstream(baseUrl: string): string | null {
  try {
    return CUSTOM_PROVIDER_UPSTREAMS[new URL(baseUrl).hostname.toLowerCase()] ?? null;
  } catch {
    return null;
  }
}

/** Null when the upstream has no quota source. */
export function readQuota(credential: QuotaCredential): Promise<QuotaReading> | null {
  return QUOTA_READERS[credential.upstream]?.(credential) ?? null;
}
