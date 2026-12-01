import "server-only";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { pushStoredProviders, resolveStoredProviderKey, type StoredProvider } from "@/lib/providers/resync";
import { listProviderModels, reconcileDiscoveredModels } from "@/lib/providers/model-discovery";

export const MODEL_AUTO_DISCOVERY_INTERVAL_MS = 60 * 60_000;

export interface DiscoveredModelMapping {
  upstreamName: string;
  alias: string;
}

export function modelMappingsEqual(a: DiscoveredModelMapping[], b: DiscoveredModelMapping[]): boolean {
  return a.length === b.length && a.every((model, i) => model.upstreamName === b[i]?.upstreamName && model.alias === b[i]?.alias);
}

/** Fetches upstream models for a provider and reconciles them with current mappings; returns null on fetch failure. */
export async function discoverModelsForProvider(params: {
  providerId: string;
  baseUrl: string;
  apiKey?: string;
  ownerUserId: string;
  currentModels: DiscoveredModelMapping[];
  excludedPatterns: string[];
}): Promise<DiscoveredModelMapping[] | null> {
  const listing = await listProviderModels(params.baseUrl, params.apiKey || undefined, params.ownerUserId);
  if (!listing.ok) {
    logger.warn({ providerId: params.providerId, reason: listing.reason }, "Model auto-discovery: fetch failed, mappings unchanged");
    return null;
  }
  return reconcileDiscoveredModels(params.currentModels, listing.modelIds, params.excludedPatterns);
}

/**
 * Hourly pass: refreshes model mappings of providers that opted into auto-discovery; a failed
 * fetch changes nothing. Changed providers go to CLIProxyAPI through the same checks as resync.
 */
export async function runModelAutoDiscovery(): Promise<void> {
  const providers = await prisma.customProvider.findMany({
    where: { autoDiscoverModels: true, isActive: true },
    include: { models: true, excludedModels: true },
  });

  const changed: StoredProvider[] = [];
  for (const provider of providers) {
    const key = resolveStoredProviderKey(provider);
    if (!key.ok) continue;

    const current = provider.models.map(({ upstreamName, alias }) => ({ upstreamName, alias }));
    const next = await discoverModelsForProvider({
      providerId: provider.providerId,
      baseUrl: provider.baseUrl,
      apiKey: key.apiKey,
      ownerUserId: provider.userId,
      currentModels: current,
      excludedPatterns: provider.excludedModels.map((entry) => entry.pattern),
    });
    if (!next || next.length === 0 || modelMappingsEqual(next, current)) continue;

    changed.push(await prisma.$transaction(async (tx) => {
      await tx.customProviderModel.deleteMany({ where: { customProviderId: provider.id } });
      return tx.customProvider.update({
        where: { id: provider.id },
        data: { models: { create: next } },
        include: { models: true, excludedModels: true },
      });
    }));
    logger.info({ providerId: provider.providerId, before: current.length, after: next.length }, "Model auto-discovery: mappings updated");
  }

  for (const result of await pushStoredProviders(changed)) {
    if (result.status !== "ok") logger.warn(result, "Model auto-discovery: provider not synced");
  }
}
