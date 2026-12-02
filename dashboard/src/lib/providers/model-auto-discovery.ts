import "server-only";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { pushStoredProviders, resolveStoredProviderKey, STORED_PROVIDER_INCLUDE, type StoredProvider } from "@/lib/providers/resync";
import { listProviderModels, reconcileDiscoveredModels, type ProviderEndpoint } from "@/lib/providers/model-discovery";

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
  endpoint: ProviderEndpoint;
  ownerUserId: string;
  currentModels: DiscoveredModelMapping[];
  excludedPatterns: string[];
}): Promise<DiscoveredModelMapping[] | null> {
  const listing = await listProviderModels(params.endpoint, params.ownerUserId);
  if (!listing.ok) {
    logger.warn({ providerId: params.providerId, reason: listing.reason }, "Model auto-discovery: fetch failed, mappings unchanged");
    return null;
  }
  return reconcileDiscoveredModels(params.currentModels, listing.modelIds, params.excludedPatterns);
}

export type DiscoveryRefresh =
  | { status: "updated"; provider: StoredProvider }
  | { status: "unchanged" }
  | { status: "failed" };

/** Refreshes a stored provider's model mappings from its upstream; a failed listing leaves them as they are. */
export async function refreshDiscoveredModels(provider: StoredProvider, apiKey: string): Promise<DiscoveryRefresh> {
  const current = provider.models.map(({ upstreamName, alias }) => ({ upstreamName, alias }));
  const next = await discoverModelsForProvider({
    providerId: provider.providerId,
    endpoint: { baseUrl: provider.baseUrl, apiKey, headers: provider.headers as Record<string, string> | null },
    ownerUserId: provider.userId,
    currentModels: current,
    excludedPatterns: provider.excludedModels.map((entry) => entry.pattern),
  });
  if (!next) return { status: "failed" };
  if (next.length === 0 || modelMappingsEqual(next, current)) return { status: "unchanged" };

  const updated = await prisma.$transaction(async (tx) => {
    await tx.customProviderModel.deleteMany({ where: { customProviderId: provider.id } });
    return tx.customProvider.update({
      where: { id: provider.id },
      data: { models: { create: next } },
      include: STORED_PROVIDER_INCLUDE,
    });
  });
  logger.info({ providerId: provider.providerId, before: current.length, after: next.length }, "Model auto-discovery: mappings updated");
  return { status: "updated", provider: updated };
}

/**
 * Hourly pass over providers that opted into auto-discovery. Each provider is pushed as soon
 * as its mappings change, so a provider that throws cannot strand updates already written.
 */
export async function runModelAutoDiscovery(): Promise<void> {
  const providers = await prisma.customProvider.findMany({
    where: { autoDiscoverModels: true, isActive: true },
    include: STORED_PROVIDER_INCLUDE,
  });

  for (const provider of providers) {
    try {
      const key = resolveStoredProviderKey(provider);
      if (!key.ok) continue;
      const refresh = await refreshDiscoveredModels(provider, key.apiKey);
      if (refresh.status !== "updated") continue;
      const [result] = await pushStoredProviders([refresh.provider]);
      if (result && result.status !== "ok") logger.warn(result, "Model auto-discovery: provider not synced");
    } catch (err) {
      logger.error({ err, providerId: provider.providerId }, "Model auto-discovery: provider failed");
    }
  }
}
