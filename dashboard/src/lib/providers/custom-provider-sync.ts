import "server-only";
import { env } from "@/lib/env";
import { getManagementUrl } from "@/lib/management-url";
import { logger } from "@/lib/logger";
import { invalidateProviderSetCaches } from "@/lib/cache";

const FETCH_TIMEOUT_MS = 10_000;

async function fetchWithTimeout(url: string, options: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal, cache: "no-store" });
  } finally {
    clearTimeout(timeoutId);
  }
}

export interface ProxyProviderConfig {
  providerId: string;
  prefix: string | null;
  baseUrl: string;
  apiKey: string;
  proxyUrl: string | null;
  headers: Record<string, string> | null;
  models: Array<{ upstreamName: string; alias: string }>;
  excludedModels: Array<{ pattern: string }>;
}

export interface SyncResult {
  syncStatus: "ok" | "failed";
  syncMessage?: string;
}

interface ManagementProviderEntry {
  name?: string;
  [key: string]: unknown;
}

function isManagementProviderEntry(value: unknown): value is ManagementProviderEntry {
  return typeof value === "object" && value !== null;
}

function toManagementEntry(config: ProxyProviderConfig): ManagementProviderEntry {
  return {
    name: config.providerId,
    prefix: config.prefix,
    "base-url": config.baseUrl,
    "api-key-entries": [{
      "api-key": config.apiKey,
      ...(config.proxyUrl ? { "proxy-url": config.proxyUrl } : {}),
    }],
    models: config.models.map((m) => ({ name: m.upstreamName, alias: m.alias })),
    "excluded-models": config.excludedModels.map((e) => e.pattern),
    ...(config.headers ? { headers: config.headers } : {}),
  };
}

/**
 * Applies provider changes to CLIProxyAPI's openai-compatibility list in one read-modify-write.
 * An upserted provider replaces every entry with its name (at the first one's position, else
 * appended); removed providers lose every entry with their name. Writes nothing when no entry changes.
 */
export async function applyProviderChanges(changes: {
  upsert?: ProxyProviderConfig[];
  remove?: string[];
}): Promise<SyncResult> {
  const upserts = new Map((changes.upsert ?? []).map((config) => [config.providerId, toManagementEntry(config)]));
  const removals = new Set(changes.remove ?? []);
  if (upserts.size === 0 && removals.size === 0) return { syncStatus: "ok" };

  const secretKey = env.MANAGEMENT_API_KEY;
  if (!secretKey) {
    return { syncStatus: "failed", syncMessage: "Backend sync unavailable - management API key not configured" };
  }
  const endpoint = `${getManagementUrl()}/openai-compatibility`;

  try {
    const getRes = await fetchWithTimeout(endpoint, { headers: { Authorization: `Bearer ${secretKey}` } });
    if (!getRes.ok) {
      await getRes.body?.cancel();
      logger.error({ status: getRes.status }, "Failed to read openai-compatibility from Management API");
      return { syncStatus: "failed", syncMessage: "Backend sync failed - CLIProxyAPI config could not be read" };
    }
    const configData = (await getRes.json()) as Record<string, unknown>;
    const current = Array.isArray(configData["openai-compatibility"])
      ? configData["openai-compatibility"].filter(isManagementProviderEntry)
      : [];

    const placed = new Set<string>();
    const next: ManagementProviderEntry[] = [];
    for (const entry of current) {
      const name = typeof entry.name === "string" ? entry.name : undefined;
      const replacement = name === undefined ? undefined : upserts.get(name);
      if (name !== undefined && replacement) {
        if (!placed.has(name)) next.push(replacement);
        placed.add(name);
      } else if (name === undefined || !removals.has(name)) {
        next.push(entry);
      }
    }
    for (const [name, entry] of upserts) {
      if (!placed.has(name)) next.push(entry);
    }
    if (upserts.size === 0 && next.length === current.length) return { syncStatus: "ok" };

    logger.info(
      { upserted: [...upserts.keys()], removed: [...removals], entryCount: next.length },
      "Syncing custom providers to CLIProxyAPI"
    );
    const putRes = await fetchWithTimeout(endpoint, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secretKey}` },
      body: JSON.stringify(next),
    });
    if (!putRes.ok) {
      const errorBody = await putRes.text().catch(() => "unreadable");
      logger.error({ status: putRes.status, errorBody }, "Management API rejected openai-compatibility update");
      return { syncStatus: "failed", syncMessage: "Backend sync failed - CLIProxyAPI rejected the change" };
    }

    invalidateProviderSetCaches();
    return { syncStatus: "ok" };
  } catch (err) {
    logger.error({ err }, "Failed to sync custom providers to Management API");
    return { syncStatus: "failed", syncMessage: "Backend sync failed - CLIProxyAPI unreachable" };
  }
}

/** The API key CLIProxyAPI currently holds for a provider; recovers keys of rows stored without one. */
export async function readLiveProviderKey(providerId: string): Promise<string | null> {
  const secretKey = env.MANAGEMENT_API_KEY;
  if (!secretKey) return null;
  try {
    const res = await fetchWithTimeout(`${getManagementUrl()}/openai-compatibility`, {
      headers: { Authorization: `Bearer ${secretKey}` },
    });
    if (!res.ok) {
      await res.body?.cancel();
      return null;
    }
    const configData = (await res.json()) as Record<string, unknown>;
    const list = Array.isArray(configData["openai-compatibility"]) ? configData["openai-compatibility"] : [];
    const entry = list.filter(isManagementProviderEntry).find((candidate) => candidate.name === providerId);
    const keyEntries = entry?.["api-key-entries"];
    const first: unknown = Array.isArray(keyEntries) ? keyEntries[0] : undefined;
    const key = isManagementProviderEntry(first) ? first["api-key"] : undefined;
    return typeof key === "string" && key.length > 0 ? key : null;
  } catch (err) {
    logger.error({ err, providerId }, "Failed to read provider key from CLIProxyAPI");
    return null;
  }
}

/**
 * Ensure CLIProxyAPI runs with `force-model-prefix: true`, so a provider with a
 * prefix only serves `<prefix>/<model>` and never unprefixed model names. This
 * is what keeps non-admin custom providers from capturing other users' traffic
 * (see lib/providers/model-prefix.ts). Returns false when it cannot be confirmed.
 */
export async function ensureForceModelPrefix(): Promise<boolean> {
  const managementUrl = getManagementUrl();
  const secretKey = env.MANAGEMENT_API_KEY;
  if (!secretKey) return false;

  try {
    const res = await fetchWithTimeout(`${managementUrl}/force-model-prefix`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${secretKey}`
      },
      body: JSON.stringify({ value: true })
    });
    if (!res.ok) {
      await res.body?.cancel();
      logger.error({ status: res.status }, "Failed to enable force-model-prefix on CLIProxyAPI");
      return false;
    }
    await res.body?.cancel();
    return true;
  } catch (err) {
    logger.error({ err }, "Failed to enable force-model-prefix on CLIProxyAPI");
    return false;
  }
}
