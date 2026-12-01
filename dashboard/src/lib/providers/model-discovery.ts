import "server-only";
import { z } from "zod";
import { logger } from "@/lib/logger";
import { checkOutboundUrl, describeOutboundUrlRejection, getFetchNetworkErrorMessage } from "@/lib/security/outbound-url";
import { isUserAdmin } from "@/lib/auth/admin";

const FETCH_TIMEOUT_MS = 10_000;

const ModelListSchema = z.object({
  data: z.array(z.object({ id: z.string() })).optional(),
  models: z.array(z.object({ id: z.string() })).optional(),
});

export type ModelListResult =
  | { ok: true; modelIds: string[] }
  | { ok: false; reason: "rejected_url" | "invalid_credentials" | "not_found" | "upstream" | "unreachable" | "timeout" | "invalid_response"; message: string };

/** Lists the model ids an OpenAI-compatible provider serves, enforcing the owner's outbound URL policy. */
export async function listProviderModels(baseUrl: string, apiKey: string | undefined, ownerUserId: string): Promise<ModelListResult> {
  const urlCheck = await checkOutboundUrl(`${baseUrl.replace(/\/+$/, "")}/models`, {
    allowPrivate: await isUserAdmin(ownerUserId),
  });
  if (!urlCheck.ok) {
    logger.warn({ hostname: urlCheck.hostname, resolvedIp: urlCheck.resolvedIp, reason: urlCheck.reason }, "Blocked outbound provider URL");
    return { ok: false, reason: "rejected_url", message: describeOutboundUrlRejection(urlCheck.reason) };
  }

  const endpoint = urlCheck.url.toString();
  try {
    const response = await fetch(endpoint, {
      headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return { ok: false, reason: "invalid_credentials", message: "Invalid credentials" };
      if (response.status === 404) return { ok: false, reason: "not_found", message: "Models endpoint not found" };
      return { ok: false, reason: "upstream", message: `Failed to fetch models (HTTP ${response.status})` };
    }
    const parsed = ModelListSchema.safeParse(await response.json());
    if (!parsed.success) return { ok: false, reason: "invalid_response", message: "Invalid response format from provider" };
    const modelIds = (parsed.data.data ?? parsed.data.models ?? []).map((model) => model.id);
    return modelIds.length > 0 ? { ok: true, modelIds } : { ok: false, reason: "not_found", message: "No models returned" };
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return { ok: false, reason: "timeout", message: "Request timed out. The provider may be unreachable." };
    }
    return {
      ok: false,
      reason: "unreachable",
      message: error instanceof Error ? getFetchNetworkErrorMessage(error, urlCheck.url.hostname) : "Failed to fetch models",
    };
  }
}

/** CLIProxyAPI excluded-model patterns: `*` matches any run of characters, case-insensitive. */
export function isExcludedModel(modelId: string, patterns: string[]): boolean {
  const id = modelId.toLowerCase();
  return patterns.some((pattern) => {
    const parts = pattern.trim().toLowerCase().split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
    return parts.length > 0 && new RegExp(`^${parts.join(".*")}$`).test(id);
  });
}

interface MappedModel {
  upstreamName: string;
  alias: string;
}

/**
 * The mappings auto-discovery keeps: every listed, non-excluded model is present; a mapping the
 * provider stopped listing is dropped only when its alias is the model id (custom aliases are the user's).
 */
export function reconcileDiscoveredModels(current: MappedModel[], listed: string[], excluded: string[]): MappedModel[] {
  const listedSet = new Set(listed);
  const kept = current.filter((model) => listedSet.has(model.upstreamName) || model.alias !== model.upstreamName);
  const mapped = new Set(kept.map((model) => model.upstreamName));
  const added = listed
    .filter((id) => !mapped.has(id) && !isExcludedModel(id, excluded))
    .map((id) => ({ upstreamName: id, alias: id }));
  return [...kept, ...added];
}
