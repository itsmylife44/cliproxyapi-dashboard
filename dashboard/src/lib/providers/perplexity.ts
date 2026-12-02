import { prisma } from "@/lib/db";
import { hashProviderKey } from "@/lib/providers/hash";
import { pushStoredProviders, STORED_PROVIDER_INCLUDE } from "@/lib/providers/resync";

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
  syncStatus: "ok" | "failed";
};

export type PerplexitySync = { status: "missing" } | { status: "foreign" } | PerplexitySyncResult;

/**
 * Brings the perplexity-pro provider's models in line with the sidecar and pushes it to
 * CLIProxyAPI through the same checks as every stored provider (a disabled provider stays out).
 * `createFor` creates the provider for that user when it doesn't exist and refuses to touch
 * one owned by someone else; null only refreshes an existing provider.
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
  if (existing && added.length === 0 && removed.length === 0) {
    return { status: "unchanged", models: names, added, removed, syncStatus: "ok" };
  }

  const provider = existing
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

  const [push] = await pushStoredProviders([provider], new Map([[PERPLEXITY_PROVIDER_ID, SIDECAR_API_KEY]]));
  return {
    status: existing ? "updated" : "created",
    models: names,
    added,
    removed,
    syncStatus: push?.status === "failed" ? "failed" : "ok",
  };
}
