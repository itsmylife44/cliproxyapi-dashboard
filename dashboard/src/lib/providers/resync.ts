import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { decryptProviderKey } from "@/lib/providers/encrypt";
import {
  ensureForceModelPrefix,
  removeCustomProvidersFromProxy,
  syncCustomProviderToProxy,
} from "@/lib/providers/custom-provider-sync";
import { effectiveProviderPrefix } from "@/lib/providers/model-prefix";
import { isUserAdmin } from "@/lib/auth/admin";
import { validateProviderEndpointUrls } from "@/lib/security/outbound-url";
import { invalidateProviderSetCaches } from "@/lib/cache";
import { logger } from "@/lib/logger";

export interface ResyncResult {
  providerId: string;
  name: string;
  status: "ok" | "skipped" | "failed";
  reason?: string;
}

export type StoredProvider = Prisma.CustomProviderGetPayload<{ include: { models: true; excludedModels: true } }>;

/**
 * The API key CLIProxyAPI gets for a stored provider. Keyless providers (e.g. local
 * Ollama, apiKeyHash null by design) get "", so the payload shape stays stable.
 * Rows hashed before encryption landed have no recoverable key: the operator must
 * re-enter it once, and until then the row is skipped.
 */
export function resolveStoredProviderKey(
  provider: Pick<StoredProvider, "providerId" | "apiKeyHash" | "apiKeyEncrypted">
): { ok: true; apiKey: string } | { ok: false; status: "skipped" | "failed"; reason: string } {
  if (provider.apiKeyHash === null) return { ok: true, apiKey: "" };
  if (!provider.apiKeyEncrypted) return { ok: false, status: "skipped", reason: "no_encrypted_key" };
  const decrypted = decryptProviderKey(provider.apiKeyEncrypted);
  if (!decrypted) {
    logger.error({ providerId: provider.providerId }, "Failed to decrypt custom provider API key");
    return { ok: false, status: "failed", reason: "decrypt_failed" };
  }
  return { ok: true, apiKey: decrypted };
}

/**
 * Pushes stored providers to CLIProxyAPI under their owner's current role: unsafe URLs
 * are evicted, non-admin providers are prefix-isolated, unrecoverable keys are skipped.
 * Every path that writes a stored provider to the proxy goes through here.
 */
export async function pushStoredProviders(providers: StoredProvider[]): Promise<ResyncResult[]> {
  if (providers.length === 0) return [];

  const results: ResyncResult[] = [];
  const unsafeProviderIds: string[] = [];
  // Resolved lazily on the first non-admin provider; see lib/providers/model-prefix.ts.
  let prefixIsolation: boolean | null = null;

  for (const provider of providers) {
    // Rows stored before URL validation existed (or before the owner lost
    // admin) must not be pushed back into CLIProxyAPI. Validate against the
    // owner's current role and evict unsafe entries from the proxy.
    const ownerIsAdmin = await isUserAdmin(provider.userId);
    const urlError = await validateProviderEndpointUrls(
      { baseUrl: provider.baseUrl, proxyUrl: provider.proxyUrl },
      ownerIsAdmin
    );
    if (urlError) {
      logger.warn(
        { providerId: provider.providerId, userId: provider.userId, baseUrl: provider.baseUrl, reason: urlError },
        "Skipping custom provider with unsafe URL"
      );
      unsafeProviderIds.push(provider.providerId);
      results.push({ providerId: provider.providerId, name: provider.name, status: "skipped", reason: "unsafe_url" });
      continue;
    }

    // Non-admin providers are always namespaced under their providerId, and are
    // only pushed once CLIProxyAPI enforces prefixes. Legacy rows get fixed here.
    const prefix = effectiveProviderPrefix({
      ownerIsAdmin,
      providerId: provider.providerId,
      requestedPrefix: provider.prefix,
    });
    if (!ownerIsAdmin) {
      if (prefixIsolation === null) prefixIsolation = await ensureForceModelPrefix();
      if (!prefixIsolation) {
        unsafeProviderIds.push(provider.providerId);
        results.push({
          providerId: provider.providerId,
          name: provider.name,
          status: "failed",
          reason: "prefix_isolation_unavailable",
        });
        continue;
      }
      if (provider.prefix !== prefix) {
        await prisma.customProvider.update({ where: { id: provider.id }, data: { prefix } });
        logger.info({ providerId: provider.providerId, prefix }, "Applied forced model prefix to non-admin provider");
      }
    }

    const key = resolveStoredProviderKey(provider);
    if (!key.ok) {
      results.push({ providerId: provider.providerId, name: provider.name, status: key.status, reason: key.reason });
      continue;
    }

    try {
      const { syncStatus, syncMessage } = await syncCustomProviderToProxy({
        providerId: provider.providerId,
        prefix,
        baseUrl: provider.baseUrl,
        apiKey: key.apiKey,
        proxyUrl: provider.proxyUrl,
        headers: provider.headers as Record<string, string> | null,
        models: provider.models,
        excludedModels: provider.excludedModels,
        isActive: provider.isActive,
      }, "update");

      results.push({ providerId: provider.providerId, name: provider.name, status: syncStatus, reason: syncMessage });
    } catch (err) {
      logger.error({ err, providerId: provider.providerId }, "Custom provider sync threw");
      results.push({ providerId: provider.providerId, name: provider.name, status: "failed", reason: "sync_threw" });
    }
  }

  if (unsafeProviderIds.length > 0) {
    const removal = await removeCustomProvidersFromProxy(unsafeProviderIds);
    if (removal.syncStatus !== "ok") {
      logger.error({ providerIds: unsafeProviderIds }, "Failed to evict unsafe providers from CLIProxyAPI");
    }
  }

  invalidateProviderSetCaches();
  return results;
}

export async function resyncCustomProviders(userId?: string): Promise<ResyncResult[]> {
  const providers = await prisma.customProvider.findMany({
    where: userId ? { userId } : undefined,
    include: { models: true, excludedModels: true },
    orderBy: { sortOrder: "asc" },
  });

  const results = await pushStoredProviders(providers);

  const synced = results.filter(r => r.status === "ok").length;
  const skipped = results.filter(r => r.status === "skipped").length;
  const failed = results.filter(r => r.status === "failed").length;
  logger.info({ synced, skipped, failed }, "Custom provider resync completed");

  return results;
}
