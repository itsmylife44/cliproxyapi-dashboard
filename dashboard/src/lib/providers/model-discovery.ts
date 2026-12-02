import "server-only";
import { z } from "zod";
import { logger } from "@/lib/logger";
import { checkOutboundUrl, describeOutboundUrlRejection, getFetchNetworkErrorMessage } from "@/lib/security/outbound-url";
import { isUserAdmin } from "@/lib/auth/admin";
import { readJsonWithinLimit } from "@/lib/fetch-utils";
import { PROVIDER_MODEL_LIMITS } from "@/lib/validation/schemas";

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
    if (body === null) return { ok: false, reason: "invalid_response", message: "Model list response is too large" };
    const parsed = ModelListSchema.safeParse(body);
    if (!parsed.success) return { ok: false, reason: "invalid_response", message: "Invalid response format from provider" };
    const modelIds = usableModelIds(parsed.data.data ?? parsed.data.models ?? []);
    if (modelIds.length > PROVIDER_MODEL_LIMITS.maxModels) {
      return { ok: false, reason: "invalid_response", message: `Provider lists more than ${PROVIDER_MODEL_LIMITS.maxModels} models` };
    }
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
 * CLIProxyAPI excluded-model patterns: `*` matches any run of characters, case-insensitive.
 * Matching is a left-to-right scan for each literal segment, so its cost stays linear in the
 * id for any pattern (a `*`-to-`.*` regex backtracks exponentially on patterns like `*a*a*b`).
 */
export function excludedModelMatcher(patterns: string[]): (modelId: string) => boolean {
  const compiled = patterns
    .map((pattern) => pattern.trim().toLowerCase())
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => pattern.split("*"));
  return (modelId) => {
    const id = modelId.toLowerCase();
    return compiled.some((segments) => matchesSegments(id, segments));
  };
}

function matchesSegments(id: string, segments: string[]): boolean {
  const first = segments[0] ?? "";
  if (segments.length === 1) return id === first;
  const last = segments[segments.length - 1] ?? "";
  if (id.length < first.length + last.length || !id.startsWith(first) || !id.endsWith(last)) return false;

  let position = first.length;
  const end = id.length - last.length;
  for (let i = 1; i < segments.length - 1; i++) {
    const segment = segments[i] ?? "";
    const found = id.indexOf(segment, position);
    if (found < 0 || found + segment.length > end) return false;
    position = found + segment.length;
  }
  return true;
}

interface MappedModel {
  upstreamName: string;
  alias: string;
}

/**
 * The mappings auto-discovery keeps: every listed, non-excluded model is present; a mapping the
 * provider stopped listing is dropped only when its alias is the model id (custom aliases are the user's).
 * Never grows past the model limit.
 */
export function reconcileDiscoveredModels(current: MappedModel[], listed: string[], excluded: string[]): MappedModel[] {
  const listedSet = new Set(listed);
  const kept = current.filter((model) => listedSet.has(model.upstreamName) || model.alias !== model.upstreamName);
  const mapped = new Set(kept.map((model) => model.upstreamName));
  const isExcluded = excludedModelMatcher(excluded);
  const added = [...listedSet]
    .filter((id) => !mapped.has(id) && !isExcluded(id))
    .slice(0, Math.max(0, PROVIDER_MODEL_LIMITS.maxModels - kept.length))
    .map((id) => ({ upstreamName: id, alias: id }));
  return [...kept, ...added];
}
