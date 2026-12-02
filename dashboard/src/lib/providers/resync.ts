import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { decryptProviderKey } from "@/lib/providers/encrypt";
import { applyProviderChanges, ensureForceModelPrefix, type ProxyProviderConfig } from "@/lib/providers/custom-provider-sync";
import { effectiveProviderPrefix } from "@/lib/providers/model-prefix";
import { isUserAdmin } from "@/lib/auth/admin";
import { validateProviderEndpointUrls } from "@/lib/security/outbound-url";
import { logger } from "@/lib/logger";

export interface ResyncResult {
  providerId: string;
  name: string;
  status: "ok" | "skipped" | "failed";
  reason?: string;
}

export const STORED_PROVIDER_INCLUDE = { models: true, excludedModels: true } as const;

export type StoredProvider = Prisma.CustomProviderGetPayload<{ include: typeof STORED_PROVIDER_INCLUDE }>;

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

type ProviderPlan =
  | { action: "upsert"; config: ProxyProviderConfig }
  | { action: "remove"; status: ResyncResult["status"]; reason?: string }
  | { action: "leave"; status: ResyncResult["status"]; reason: string };

/** What CLIProxyAPI should hold for one stored provider under its owner's current role. */
async function planProvider(
  provider: StoredProvider,
  prefixIsolation: () => Promise<boolean>,
  knownApiKey: string | undefined
): Promise<ProviderPlan> {
  if (!provider.isActive) return { action: "remove", status: "ok", reason: "inactive" };

  // Rows stored before URL validation existed (or before the owner lost admin)
  // must not reach CLIProxyAPI: validate against the owner's current role.
  const ownerIsAdmin = await isUserAdmin(provider.userId);
  const urlError = await validateProviderEndpointUrls(
    { baseUrl: provider.baseUrl, proxyUrl: provider.proxyUrl },
    ownerIsAdmin
  );
  if (urlError) {
    logger.warn(
      { providerId: provider.providerId, userId: provider.userId, baseUrl: provider.baseUrl, reason: urlError },
      "Evicting custom provider with unsafe URL"
    );
    return { action: "remove", status: "skipped", reason: "unsafe_url" };
  }

  // Non-admin providers are always namespaced under their providerId, and are
  // only pushed once CLIProxyAPI enforces prefixes. Legacy rows get fixed here.
  const prefix = effectiveProviderPrefix({
    ownerIsAdmin,
    providerId: provider.providerId,
    requestedPrefix: provider.prefix,
  });
  if (!ownerIsAdmin) {
    if (!(await prefixIsolation())) return { action: "remove", status: "failed", reason: "prefix_isolation_unavailable" };
    if (provider.prefix !== prefix) {
      await prisma.customProvider.update({ where: { id: provider.id }, data: { prefix } });
      logger.info({ providerId: provider.providerId, prefix }, "Applied forced model prefix to non-admin provider");
    }
  }

  const key = knownApiKey !== undefined ? { ok: true as const, apiKey: knownApiKey } : resolveStoredProviderKey(provider);
  if (!key.ok) return { action: "leave", status: key.status, reason: key.reason };

  return {
    action: "upsert",
    config: {
      providerId: provider.providerId,
      prefix,
      baseUrl: provider.baseUrl,
      apiKey: key.apiKey,
      proxyUrl: provider.proxyUrl,
      headers: provider.headers as Record<string, string> | null,
      models: provider.models,
      excludedModels: provider.excludedModels,
    },
  };
}

/**
 * Makes CLIProxyAPI match the given stored providers under their owners' current roles:
 * active, safe providers are written; inactive, unsafe or unisolatable ones are removed;
 * rows without a recoverable key are left untouched. This is the only path from stored
 * providers to CLIProxyAPI. One provider failing its checks does not hold back the others.
 * `knownApiKeys` (by providerId) carries keys a request just supplied, for installs that store none.
 */
export async function pushStoredProviders(
  providers: StoredProvider[],
  knownApiKeys: ReadonlyMap<string, string> = new Map()
): Promise<ResyncResult[]> {
  if (providers.length === 0) return [];

  // Resolved once, on the first non-admin provider; see lib/providers/model-prefix.ts.
  let prefixIsolation: Promise<boolean> | null = null;
  const ensurePrefixIsolation = () => (prefixIsolation ??= ensureForceModelPrefix());

  const planned: Array<{ provider: StoredProvider; plan: ProviderPlan }> = [];
  for (const provider of providers) {
    try {
      planned.push({ provider, plan: await planProvider(provider, ensurePrefixIsolation, knownApiKeys.get(provider.providerId)) });
    } catch (err) {
      logger.error({ err, providerId: provider.providerId }, "Custom provider check threw");
      planned.push({ provider, plan: { action: "leave", status: "failed", reason: "check_threw" } });
    }
  }

  const upsert = planned.flatMap(({ plan }) => (plan.action === "upsert" ? [plan.config] : []));
  const remove = planned.flatMap(({ provider, plan }) => (plan.action === "remove" ? [provider.providerId] : []));
  const sync = await applyProviderChanges({ upsert, remove });

  return planned.map(({ provider, plan }) => {
    const base = { providerId: provider.providerId, name: provider.name };
    if (plan.action === "leave") return { ...base, status: plan.status, reason: plan.reason };
    if (sync.syncStatus === "failed") return { ...base, status: "failed", reason: sync.syncMessage };
    return plan.action === "upsert" ? { ...base, status: "ok" } : { ...base, status: plan.status, reason: plan.reason };
  });
}

export async function resyncCustomProviders(userId?: string): Promise<ResyncResult[]> {
  const providers = await prisma.customProvider.findMany({
    where: userId ? { userId } : undefined,
    include: STORED_PROVIDER_INCLUDE,
    orderBy: { sortOrder: "asc" },
  });

  const results = await pushStoredProviders(providers);

  const synced = results.filter(r => r.status === "ok").length;
  const skipped = results.filter(r => r.status === "skipped").length;
  const failed = results.filter(r => r.status === "failed").length;
  logger.info({ synced, skipped, failed }, "Custom provider resync completed");

  return results;
}
