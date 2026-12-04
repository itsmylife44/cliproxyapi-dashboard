import "server-only";
import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { logger } from "@/lib/logger";
import { pushStoredProviders, resolveStoredProviderKey, STORED_PROVIDER_INCLUDE, type StoredProvider } from "@/lib/providers/resync";
import { listProviderModels, reconcileDiscoveredModels, type ProviderEndpoint } from "@/lib/providers/model-discovery";
import { AUTO_DISCOVERY_LIMITS } from "@/lib/validation/schemas";

/** Central bounds for the hourly pass; see also AUTO_DISCOVERY_LIMITS in validation/schemas.ts. */
export const MODEL_AUTO_DISCOVERY_INTERVAL_MS = 60 * 60_000;
/** At most this many providers list their upstream concurrently. */
const DISCOVERY_CONCURRENCY = 4;
/** A single pass spends at most this long listing upstreams; providers past it go first in the next pass. */
const DISCOVERY_PASS_BUDGET_MS = 60_000;

interface DiscoveredModelMapping {
  upstreamName: string;
  alias: string;
}

export class AutoDiscoveryCapError extends Error {
  constructor() {
    super(`Auto-discovery is limited to ${AUTO_DISCOVERY_LIMITS.maxProvidersPerUser} providers per user`);
  }
}

type ProviderCounter = Pick<Prisma.TransactionClient, "customProvider">;

/** Throws AutoDiscoveryCapError when `ownerUserId` already has the most providers with auto-discovery on. Admins are exempt. */
export async function checkAutoDiscoverySlot(db: ProviderCounter, ownerUserId: string, ownerIsAdmin: boolean): Promise<void> {
  if (ownerIsAdmin) return;
  const optedIn = await db.customProvider.count({ where: { userId: ownerUserId, autoDiscoverModels: true } });
  if (optedIn >= AUTO_DISCOVERY_LIMITS.maxProvidersPerUser) throw new AutoDiscoveryCapError();
}

/**
 * The authoritative cap check, inside the transaction that turns discovery on: a per-owner lock
 * serializes it, so parallel requests cannot both pass the count.
 */
export async function claimAutoDiscoverySlot(tx: Prisma.TransactionClient, ownerUserId: string, ownerIsAdmin: boolean): Promise<void> {
  if (ownerIsAdmin) return;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`auto-discovery:${ownerUserId}`}))`;
  await checkAutoDiscoverySlot(tx, ownerUserId, ownerIsAdmin);
}

export type DiscoveryResult = { ok: true; models: DiscoveredModelMapping[] } | { ok: false; message: string };

/** Lists a provider's upstream models and adds the new, non-excluded ones to its current mappings. */
export async function discoverModelsForProvider(params: {
  providerId: string;
  endpoint: ProviderEndpoint;
  ownerUserId: string;
  currentModels: DiscoveredModelMapping[];
  excludedPatterns: string[];
}): Promise<DiscoveryResult> {
  const listing = await listProviderModels(params.endpoint, params.ownerUserId);
  if (!listing.ok) {
    logger.warn({ providerId: params.providerId, reason: listing.reason }, "Model auto-discovery: listing failed, mappings unchanged");
    return { ok: false, message: listing.message };
  }
  const { models, overflow } = reconcileDiscoveredModels(params.currentModels, listing.modelIds, params.excludedPatterns);
  if (overflow > 0) {
    logger.warn({ providerId: params.providerId, overflow }, "Model auto-discovery: model limit reached, newly listed models not added");
  }
  return { ok: true, models };
}

/**
 * Writes a freshly discovered mapping set when the row still is what the listing started from. The
 * write claims the row with a conditional update on `updatedAt`, which every edit of the row bumps, so
 * a concurrent edit either lands first and the claim matches nothing, or waits for this transaction.
 */
async function refreshDiscoveredModels(provider: StoredProvider, apiKey: string): Promise<void> {
  const current = provider.models.map(({ upstreamName, alias }) => ({ upstreamName, alias }));
  const discovered = await discoverModelsForProvider({
    providerId: provider.providerId,
    endpoint: { baseUrl: provider.baseUrl, apiKey, headers: provider.headers as Record<string, string> | null },
    ownerUserId: provider.userId,
    currentModels: current,
    excludedPatterns: provider.excludedModels.map((entry) => entry.pattern),
  });
  if (!discovered.ok || discovered.models.length === current.length) return;
  const added = discovered.models.slice(current.length);

  await prisma.$transaction(async (tx) => {
    const claim = await tx.customProvider.updateMany({
      where: { id: provider.id, updatedAt: provider.updatedAt, autoDiscoverModels: true, isActive: true },
      data: { updatedAt: new Date() },
    });
    if (claim.count === 0) {
      logger.info({ providerId: provider.providerId }, "Model auto-discovery: provider changed while listing, keeping stored mappings");
      return;
    }
    await tx.customProviderModel.createMany({ data: added.map((model) => ({ ...model, customProviderId: provider.id })) });
    logger.info({ providerId: provider.providerId, before: current.length, after: discovered.models.length }, "Model auto-discovery: mappings updated");
  });
}

/** Where the next pass starts: just after the last provider this process attempted, so deferred ones go first. */
let resumeAfterProviderId: string | null = null;

/**
 * Hourly pass over providers that opted into auto-discovery: refreshes their mappings, then pushes
 * them all at once. A small pool lists upstreams under a total time budget; providers it does not
 * reach are first in line next pass. The push writes only what differs from what CLIProxyAPI holds,
 * so a provider whose earlier push failed is retried here.
 */
export async function runModelAutoDiscovery(): Promise<void> {
  const where = { autoDiscoverModels: true, isActive: true };
  const found = await prisma.customProvider.findMany({ where, include: STORED_PROVIDER_INCLUDE });
  if (found.length === 0) return;
  // Ordered here, not in SQL: the resume point is compared in JS, and the database's collation
  // may order ids differently, which would skip some providers on every pass.
  const ordered = found.sort((a, b) => (a.providerId < b.providerId ? -1 : a.providerId > b.providerId ? 1 : 0));
  const start = resumeAfterProviderId === null ? 0 : ordered.findIndex((p) => p.providerId > resumeAfterProviderId!);
  const providers = start <= 0 ? ordered : [...ordered.slice(start), ...ordered.slice(0, start)];

  const deadline = Date.now() + DISCOVERY_PASS_BUDGET_MS;
  let next = 0;

  async function worker(): Promise<void> {
    while (next < providers.length && Date.now() < deadline) {
      const provider = providers[next++]!;
      resumeAfterProviderId = provider.providerId;
      try {
        const key = resolveStoredProviderKey(provider);
        if (key.ok) {
          await refreshDiscoveredModels(provider, key.apiKey);
        } else {
          // The operator must re-enter the key before this row can refresh or route again.
          logger.warn({ providerId: provider.providerId, reason: key.reason }, "Model auto-discovery: skipped provider with unrecoverable key");
        }
      } catch (err) {
        logger.error({ err, providerId: provider.providerId }, "Model auto-discovery: provider failed");
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(DISCOVERY_CONCURRENCY, providers.length) }, () => worker()));
  if (next < providers.length) {
    logger.warn({ deferred: providers.slice(next).map((p) => p.providerId) }, "Model auto-discovery: providers deferred to the next pass by the time budget");
  }
  for (const result of await pushStoredProviders(where, new Map(), { keepUnresolved: true })) {
    if (result.status !== "ok") logger.warn(result, "Model auto-discovery: provider not synced");
  }
}
