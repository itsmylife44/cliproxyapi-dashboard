import "server-only";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { decryptProviderKey } from "@/lib/providers/encrypt";
import { syncCustomProviderToProxy } from "@/lib/providers/custom-provider-sync";
import { listProviderModels, reconcileDiscoveredModels } from "@/lib/providers/model-discovery";

export const MODEL_AUTO_DISCOVERY_INTERVAL_MS = 60 * 60_000;

/** Hourly pass: refreshes model mappings of providers that opted into auto-discovery; a failed fetch changes nothing. */
export async function runModelAutoDiscovery(): Promise<void> {
  const providers = await prisma.customProvider.findMany({
    where: { autoDiscoverModels: true, isActive: true },
    include: { models: true, excludedModels: true },
  });

  for (const provider of providers) {
    const apiKey = provider.apiKeyEncrypted ? decryptProviderKey(provider.apiKeyEncrypted) : "";
    if (apiKey === null) {
      logger.error({ providerId: provider.providerId }, "Model auto-discovery: failed to decrypt API key");
      continue;
    }
    const listing = await listProviderModels(provider.baseUrl, apiKey || undefined, provider.userId);
    if (!listing.ok) {
      logger.warn({ providerId: provider.providerId, reason: listing.reason }, "Model auto-discovery: fetch failed, mappings unchanged");
      continue;
    }

    const excluded = provider.excludedModels.map((entry) => entry.pattern);
    const current = provider.models.map(({ upstreamName, alias }) => ({ upstreamName, alias }));
    const next = reconcileDiscoveredModels(current, listing.modelIds, excluded);
    const unchanged = next.length === current.length &&
      next.every((model, i) => model.upstreamName === current[i]?.upstreamName && model.alias === current[i]?.alias);
    if (next.length === 0 || unchanged) continue;

    const updated = await prisma.$transaction(async (tx) => {
      await tx.customProviderModel.deleteMany({ where: { customProviderId: provider.id } });
      return tx.customProvider.update({
        where: { id: provider.id },
        data: { models: { create: next } },
        include: { models: true, excludedModels: true },
      });
    });

    const sync = await syncCustomProviderToProxy({
      providerId: updated.providerId,
      prefix: updated.prefix,
      baseUrl: updated.baseUrl,
      apiKey,
      proxyUrl: updated.proxyUrl,
      headers: updated.headers as Record<string, string> | null,
      models: updated.models,
      excludedModels: updated.excludedModels,
    }, "update");
    logger.info(
      { providerId: provider.providerId, before: current.length, after: next.length, syncStatus: sync.syncStatus },
      "Model auto-discovery: mappings updated",
    );
  }
}
