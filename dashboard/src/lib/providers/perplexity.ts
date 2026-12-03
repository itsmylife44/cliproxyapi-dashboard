import { prisma } from "@/lib/db";
import { hashProviderKey } from "@/lib/providers/hash";
import { pushStoredProviders, STORED_PROVIDER_INCLUDE, type ResyncResult } from "@/lib/providers/resync";

export const PERPLEXITY_PROVIDER_ID = "perplexity-pro";
const SIDECAR_BASE_URL = "http://perplexity-sidecar:8766/v1";
// The sidecar ignores the key; CLIProxyAPI just needs one to send.
const SIDECAR_API_KEY = "sk-perplexity-sidecar";
const SIDECAR_FETCH_TIMEOUT_MS = 5_000;

export function isPerplexityEnabled(): boolean {
  return Boolean(process.env.PERPLEXITY_SIDECAR_SECRET?.trim());
}

async function fetchSidecarModels(): Promise<Array<{ upstreamName: string; alias: string }>> {
  const res = await fetch(`${SIDECAR_BASE_URL}/models`, {
    signal: AbortSignal.timeout(SIDECAR_FETCH_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`Sidecar /v1/models returned ${res.status}`);
  }
  const data = (await res.json()) as { data?: Array<{ id: string }> };
  const models = data.data ?? [];
  if (models.length === 0) throw new Error("Sidecar returned empty model list");
  return models.map((m) => ({ upstreamName: m.id, alias: m.id }));
}

export type PerplexitySyncResult = {
  status: "created" | "updated" | "unchanged";
  models: string[];
  added: string[];
  removed: string[];
  /** Whether CLIProxyAPI holds the provider as stored; `reason` says why not. */
  syncStatus: ResyncResult["status"];
  reason?: string;
};

export type PerplexitySync = { status: "missing" } | { status: "foreign" } | PerplexitySyncResult;

/**
 * Brings the perplexity-pro provider's models in line with the sidecar and pushes it to
 * CLIProxyAPI through the same checks as every stored provider. `createFor` creates the
 * provider for that user when it doesn't exist and refuses to touch one owned by someone
 * else; null only refreshes an existing provider. Synced only when CLIProxyAPI holds it.
 */
export async function syncPerplexityProvider(createFor: string | null): Promise<PerplexitySync> {
  const models = await fetchSidecarModels();
  const names = models.map((m) => m.upstreamName);
  const existing = await prisma.customProvider.findUnique({
    where: { providerId: PERPLEXITY_PROVIDER_ID },
    include: STORED_PROVIDER_INCLUDE,
  });

  if (!existing && !createFor) return { status: "missing" };
  if (existing && createFor && existing.userId !== createFor) return { status: "foreign" };

  const before = new Set(existing?.models.map((m) => m.upstreamName) ?? []);
  const added = names.filter((name) => !before.has(name));
  const removed = [...before].filter((name) => !names.includes(name));
  const unchanged = existing !== null && added.length === 0 && removed.length === 0;

  const provider = unchanged
    ? existing
    : existing
    ? await prisma.$transaction(async (tx) => {
        await tx.customProviderModel.deleteMany({ where: { customProviderId: existing.id } });
        return tx.customProvider.update({
          where: { id: existing.id },
          data: { models: { create: models } },
          include: STORED_PROVIDER_INCLUDE,
        });
      })
    : await prisma.customProvider.create({
        data: {
          userId: createFor!,
          providerId: PERPLEXITY_PROVIDER_ID,
          name: "Perplexity Pro",
          baseUrl: SIDECAR_BASE_URL,
          apiKeyHash: hashProviderKey(SIDECAR_API_KEY),
          prefix: null,
          proxyUrl: null,
          headers: {},
          models: { create: models },
        },
        include: STORED_PROVIDER_INCLUDE,
      });

  // Pushed even when the models are unchanged: it writes nothing then, but reports a row CLIProxyAPI evicted.
  const [push] = await pushStoredProviders({ id: provider.id }, new Map([[PERPLEXITY_PROVIDER_ID, SIDECAR_API_KEY]]));
  return {
    status: unchanged ? "unchanged" : existing ? "updated" : "created",
    models: names,
    added,
    removed,
    syncStatus: push?.status ?? "failed",
    reason: push?.reason,
  };
}
