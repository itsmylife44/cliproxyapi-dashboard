import "server-only";
import { z } from "zod";
import { logger } from "@/lib/logger";
import { checkOutboundUrl, describeOutboundUrlRejection, getFetchNetworkErrorMessage } from "@/lib/security/outbound-url";
import { isUserAdmin } from "@/lib/auth/admin";
import { readJsonWithinLimit } from "@/lib/fetch-utils";
import { PROVIDER_MODEL_LIMITS } from "@/lib/validation/schemas";
import { excludedModelMatcher } from "@/lib/providers/excluded-models";

const FETCH_TIMEOUT_MS = 10_000;

const ModelListSchema = z.object({
  data: z.array(z.object({ id: z.string() })).optional(),
  models: z.array(z.object({ id: z.string() })).optional(),
});

export type ModelListResult =
  | { ok: true; modelIds: string[] }
  | { ok: false; reason: "rejected_url" | "invalid_credentials" | "not_found" | "upstream" | "unreachable" | "timeout" | "invalid_response"; message: string };

export interface ProviderEndpoint {
  baseUrl: string;
  apiKey?: string;
  headers?: Record<string, string> | null;
}

/** Usable ids from an upstream listing: unique, non-empty, within the id length limit. */
function usableModelIds(listed: Array<{ id: string }>): string[] {
  const ids = new Set<string>();
  for (const { id } of listed) {
    if (id.length > 0 && id.length <= PROVIDER_MODEL_LIMITS.idMaxLength) ids.add(id);
  }
  return [...ids];
}

/** Lists the model ids an OpenAI-compatible provider serves, enforcing the owner's outbound URL policy. */
export async function listProviderModels(endpoint: ProviderEndpoint, ownerUserId: string): Promise<ModelListResult> {
  const urlCheck = await checkOutboundUrl(`${endpoint.baseUrl.replace(/\/+$/, "")}/models`, {
    allowPrivate: await isUserAdmin(ownerUserId),
  });
  if (!urlCheck.ok) {
    logger.warn({ hostname: urlCheck.hostname, resolvedIp: urlCheck.resolvedIp, reason: urlCheck.reason }, "Blocked outbound provider URL");
    return { ok: false, reason: "rejected_url", message: describeOutboundUrlRejection(urlCheck.reason) };
  }

  try {
    const response = await fetch(urlCheck.url.toString(), {
      headers: {
        ...endpoint.headers,
        "Content-Type": "application/json",
        ...(endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {}),
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return { ok: false, reason: "invalid_credentials", message: "Invalid credentials" };
      if (response.status === 404) return { ok: false, reason: "not_found", message: "Models endpoint not found" };
      return { ok: false, reason: "upstream", message: `Failed to fetch models (HTTP ${response.status})` };
    }
    const body = await readJsonWithinLimit(response, PROVIDER_MODEL_LIMITS.maxListingBytes);
    if (body === null) {
      return { ok: false, reason: "invalid_response", message: `Model listing is larger than ${PROVIDER_MODEL_LIMITS.maxListingBytes / (1024 * 1024)} MiB` };
    }
    const parsed = ModelListSchema.safeParse(body);
    if (!parsed.success) return { ok: false, reason: "invalid_response", message: "Invalid response format from provider" };
    const modelIds = usableModelIds(parsed.data.data ?? parsed.data.models ?? []);
    return modelIds.length > 0 ? { ok: true, modelIds } : { ok: false, reason: "not_found", message: "No models returned" };
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return { ok: false, reason: "timeout", message: "Request timed out. The provider may be unreachable." };
    }
    if (error instanceof SyntaxError) return { ok: false, reason: "invalid_response", message: "Invalid response format from provider" };
    return {
      ok: false,
      reason: "unreachable",
      message: error instanceof Error ? getFetchNetworkErrorMessage(error, urlCheck.url.hostname) : "Failed to fetch models",
    };
  }
}


/**
 * The mappings auto-discovery keeps. Add-only: listed, non-excluded models are appended and
 * existing mappings are never dropped, so a short or transient listing cannot silently remove
 * models. The result holds every upstream name and alias at most once and never grows past the
 * model limit; `overflow` counts listed models left out by that limit.
 */
export function reconcileDiscoveredModels(
  current: MappedModel[],
  listed: string[],
  excluded: string[]
): { models: MappedModel[]; overflow: number } {
  const knownAliases = new Set(current.map((model) => model.alias));
  const mapped = new Set(current.map((model) => model.upstreamName));
  const isExcluded = excludedModelMatcher(excluded);
  const candidates = [...new Set(listed)].filter((id) => !mapped.has(id) && !knownAliases.has(id) && !isExcluded(id));
  const room = Math.max(0, PROVIDER_MODEL_LIMITS.maxModels - current.length);
  const added = candidates.slice(0, room).map((id) => ({ upstreamName: id, alias: id }));
  return { models: [...current, ...added], overflow: candidates.length - added.length };
}

interface MappedModel {
  upstreamName: string;
  alias: string;
}
