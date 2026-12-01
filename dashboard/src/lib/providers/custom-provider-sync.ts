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

export interface SyncProviderData {
  providerId: string;
  prefix?: string | null;
  baseUrl: string;
  apiKey: string;
  proxyUrl?: string | null;
  headers?: Record<string, string> | null;
  models: Array<{ upstreamName: string; alias: string }>;
  excludedModels: Array<{ pattern: string }>;
  /** false keeps the provider stored but out of CLIProxyAPI. */
  isActive?: boolean;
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

/**
 * Syncs a custom provider to CLIProxyAPI Management API.
 * 
 * For POST (create): Adds new provider entry to openai-compatibility list.
 * For PATCH (update): Updates existing provider entry in openai-compatibility list.
 * 
 * @param providerData - Provider configuration data
 * @param operation - "create" or "update"
 * @returns Sync status and optional error message
 */
export async function syncCustomProviderToProxy(
  providerData: SyncProviderData,
  operation: "create" | "update",
  prefetchedConfig?: ManagementProviderEntry[]
): Promise<SyncResult> {
  const managementUrl = getManagementUrl();
  const secretKey = env.MANAGEMENT_API_KEY;

  if (!secretKey) {
    return {
      syncStatus: "failed",
      syncMessage: "Backend sync unavailable - management API key not configured"
    };
  }

  try {
    let currentList: ManagementProviderEntry[];

    if (prefetchedConfig) {
      currentList = prefetchedConfig;
    } else {
      const getRes = await fetchWithTimeout(`${managementUrl}/openai-compatibility`, {
        headers: { "Authorization": `Bearer ${secretKey}` }
      });

      if (!getRes.ok) {
        await getRes.body?.cancel();
        logger.error({ status: getRes.status }, "Failed to fetch current config from Management API");
        return {
          syncStatus: "failed",
          syncMessage: `Backend sync failed - provider ${operation === "create" ? "created" : "updated"} but may not work immediately`
        };
      }

      const configData = await getRes.json() as Record<string, unknown>;
      const openAiCompatibility = configData["openai-compatibility"];
      currentList = Array.isArray(openAiCompatibility)
        ? openAiCompatibility.filter(isManagementProviderEntry)
        : [];
    }

    const newEntry = {
      name: providerData.providerId,
      prefix: providerData.prefix,
      "base-url": providerData.baseUrl,
      "api-key-entries": [{ 
        "api-key": providerData.apiKey,
        ...(providerData.proxyUrl ? { "proxy-url": providerData.proxyUrl } : {})
      }],
      models: providerData.models.map(m => ({ name: m.upstreamName, alias: m.alias })),
      "excluded-models": providerData.excludedModels.map(e => e.pattern),
      ...(providerData.headers ? { headers: providerData.headers } : {})
    };

    const others = currentList.filter((entry) => entry.name !== providerData.providerId);
    let newList: unknown[];
    if (providerData.isActive === false) {
      newList = others;
    } else if (operation === "create") {
      newList = [...currentList, newEntry];
    } else {
      // Update: replace existing entry in place, or append if not found (e.g. after proxy restart)
      const existingIndex = currentList.findIndex((entry) => entry.name === providerData.providerId);
      newList = existingIndex >= 0
        ? currentList.map((entry, i) => (i === existingIndex ? newEntry : entry))
        : [...others, newEntry];
    }

    logger.info({ operation, providerId: providerData.providerId, entryCount: newList.length }, "Syncing provider to CLIProxyAPI");

    const putRes = await fetchWithTimeout(`${managementUrl}/openai-compatibility`, {
      method: "PUT",
      headers: { 
        "Content-Type": "application/json",
        "Authorization": `Bearer ${secretKey}` 
      },
      body: JSON.stringify(newList)
    });

    if (!putRes.ok) {
      const errorBody = await putRes.text().catch(() => "unreadable");
      logger.error({ status: putRes.status, errorBody }, `Failed to sync custom provider to Management API (${operation})`);
      return {
        syncStatus: "failed",
        syncMessage: `Backend sync failed - provider ${operation === "create" ? "created" : "updated"} but may not work immediately`
      };
    }

    invalidateProviderSetCaches();

    return {
      syncStatus: "ok"
    };

  } catch (syncError) {
    logger.error({ err: syncError }, `Failed to sync custom provider to Management API (${operation})`);
    return {
      syncStatus: "failed",
      syncMessage: `Backend sync failed - provider ${operation === "create" ? "created" : "updated"} but may not work immediately`
    };
  }
}

/**
 * Remove custom provider entries from CLIProxyAPI's openai-compatibility list.
 * Used by resync to evict providers whose stored URLs no longer pass validation,
 * so an unsafe entry cannot survive in the proxy config across restarts.
 */
export async function removeCustomProvidersFromProxy(providerIds: string[]): Promise<SyncResult> {
  if (providerIds.length === 0) return { syncStatus: "ok" };

  const managementUrl = getManagementUrl();
  const secretKey = env.MANAGEMENT_API_KEY;
  if (!secretKey) {
    return { syncStatus: "failed", syncMessage: "Backend sync unavailable - management API key not configured" };
  }

  try {
    const getRes = await fetchWithTimeout(`${managementUrl}/openai-compatibility`, {
      headers: { "Authorization": `Bearer ${secretKey}` }
    });
    if (!getRes.ok) {
      await getRes.body?.cancel();
      logger.error({ status: getRes.status }, "Failed to fetch current config for provider removal");
      return { syncStatus: "failed", syncMessage: "Backend removal failed" };
    }

    const configData = await getRes.json() as Record<string, unknown>;
    const openAiCompatibility = configData["openai-compatibility"];
    const currentList = Array.isArray(openAiCompatibility)
      ? openAiCompatibility.filter(isManagementProviderEntry)
      : [];

    const toRemove = new Set(providerIds);
    const newList = currentList.filter((entry) => !(typeof entry.name === "string" && toRemove.has(entry.name)));
    if (newList.length === currentList.length) return { syncStatus: "ok" };

    const putRes = await fetchWithTimeout(`${managementUrl}/openai-compatibility`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${secretKey}`
      },
      body: JSON.stringify(newList)
    });
    if (!putRes.ok) {
      await putRes.body?.cancel();
      logger.error({ status: putRes.status }, "Failed to remove custom providers from Management API");
      return { syncStatus: "failed", syncMessage: "Backend removal failed" };
    }

    invalidateProviderSetCaches();
    logger.warn({ providerIds: [...toRemove] }, "Removed custom providers with unsafe URLs from CLIProxyAPI");
    return { syncStatus: "ok" };
  } catch (err) {
    logger.error({ err }, "Failed to remove custom providers from Management API");
    return { syncStatus: "failed", syncMessage: "Backend removal failed" };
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
