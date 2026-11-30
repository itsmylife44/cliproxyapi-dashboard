import { prisma } from "@/lib/db";
import { decryptProviderKey } from "@/lib/providers/encrypt";
import {
  ensureForceModelPrefix,
  removeCustomProvidersFromProxy,
  syncCustomProviderToProxy,
} from "@/lib/providers/custom-provider-sync";
import { effectiveProviderPrefix } from "@/lib/providers/model-prefix";
import { isUserAdmin } from "@/lib/auth/admin";
import { validateProviderEndpointUrls } from "@/lib/security/outbound-url";
import { getProviderUrlPolicy } from "@/lib/security/provider-url-policy";
import { invalidateProxyModelsCache } from "@/lib/cache";
import { logger } from "@/lib/logger";

export interface ResyncResult {
  providerId: string;
  name: string;
  status: "ok" | "skipped" | "failed";
  reason?: string;
}

export async function resyncCustomProviders(userId?: string): Promise<ResyncResult[]> {
  const providers = await prisma.customProvider.findMany({
    where: userId ? { userId } : undefined,
    include: { models: true, excludedModels: true },
    orderBy: { sortOrder: "asc" },
  });

  if (providers.length === 0) return [];

  const results: ResyncResult[] = [];
  const unsafeProviderIds: string[] = [];
  // Resolved lazily on the first non-admin provider; see lib/providers/model-prefix.ts.
  let prefixIsolation: boolean | null = null;

  for (const provider of providers) {
    // Rows stored before URL validation existed (or before the owner lost
    // privileges) must not be pushed back into CLIProxyAPI. Validate against
    // the owner's current policy and evict unsafe entries from the proxy.
    const urlError = await validateProviderEndpointUrls(
      { baseUrl: provider.baseUrl, proxyUrl: provider.proxyUrl },
      await getProviderUrlPolicy(provider.userId)
    );
    if (urlError) {
      logger.warn(
        { providerId: provider.providerId, userId: provider.userId, baseUrl: provider.baseUrl, reason: urlError },
        "Resync: skipping custom provider with unsafe URL"
      );
      unsafeProviderIds.push(provider.providerId);
      results.push({ providerId: provider.providerId, name: provider.name, status: "skipped", reason: "unsafe_url" });
      continue;
    }

    // Non-admin providers are always namespaced under their providerId, and are
    // only pushed once CLIProxyAPI enforces prefixes. Legacy rows get fixed here.
    const ownerIsAdmin = await isUserAdmin(provider.userId);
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
        logger.info({ providerId: provider.providerId, prefix }, "Resync: applied forced model prefix to non-admin provider");
      }
    }

    // Keyless providers (e.g. local Ollama): apiKeyHash is null by design.
    // Sync them with an empty key — Management API payload shape stays stable
    // and downstream consumers see a consistent "api-key-entries": [{ "api-key": "" }].
    // See PATCH /api/custom-providers/[id] for the matching read-path logic.
    const isKeyless = provider.apiKeyHash === null;
    let apiKey = "";

    if (!isKeyless) {
      if (!provider.apiKeyEncrypted) {
        // Legacy row: hash was stored before encryption landed. Operator must
        // re-enter the key once so we can encrypt it; skip for now.
        results.push({ providerId: provider.providerId, name: provider.name, status: "skipped", reason: "no_encrypted_key" });
        continue;
      }

      const decrypted = decryptProviderKey(provider.apiKeyEncrypted);
      if (!decrypted) {
        results.push({ providerId: provider.providerId, name: provider.name, status: "failed", reason: "decrypt_failed" });
        logger.error({ providerId: provider.providerId }, "Resync: failed to decrypt API key");
        continue;
      }
      apiKey = decrypted;
    }

    try {
      const { syncStatus, syncMessage } = await syncCustomProviderToProxy({
        providerId: provider.providerId,
        prefix,
        baseUrl: provider.baseUrl,
        apiKey,
        proxyUrl: provider.proxyUrl,
        headers: provider.headers as Record<string, string> | null,
        models: provider.models,
        excludedModels: provider.excludedModels,
      }, "update");

      results.push({ providerId: provider.providerId, name: provider.name, status: syncStatus, reason: syncMessage });
    } catch (err) {
      logger.error({ err, providerId: provider.providerId }, "Resync: sync threw");
      results.push({ providerId: provider.providerId, name: provider.name, status: "failed", reason: "sync_threw" });
    }
  }

  if (unsafeProviderIds.length > 0) {
    const removal = await removeCustomProvidersFromProxy(unsafeProviderIds);
    if (removal.syncStatus !== "ok") {
      logger.error({ providerIds: unsafeProviderIds }, "Resync: failed to evict unsafe providers from CLIProxyAPI");
    }
  }

  invalidateProxyModelsCache();

  const synced = results.filter(r => r.status === "ok").length;
  const skipped = results.filter(r => r.status === "skipped").length;
  const failed = results.filter(r => r.status === "failed").length;
  logger.info({ synced, skipped, failed }, "Custom provider resync completed");

  return results;
}
