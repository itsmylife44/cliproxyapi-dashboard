import { prisma } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { decryptProviderKey } from "@/lib/providers/encrypt";
import {
  applyProviderChanges,
  ensureForceModelPrefix,
  withProviderListLock,
  type ProxyProviderConfig,
} from "@/lib/providers/custom-provider-sync";
import { servedModels } from "@/lib/providers/excluded-models";
import { effectiveProviderPrefix } from "@/lib/providers/model-prefix";
import { isUserAdmin } from "@/lib/auth/admin";
import { validateProviderEndpointUrls } from "@/lib/security/outbound-url";
import { logger } from "@/lib/logger";

export interface ResyncResult {
  providerId: string;
  name: string;
  /** `unverified`: written, but CLIProxyAPI could not be read to confirm what it holds. */
  status: "ok" | "skipped" | "failed" | "unverified";
  reason?: string;
}

export const STORED_PROVIDER_INCLUDE = { models: true, excludedModels: true } as const;

export type StoredProvider = Prisma.CustomProviderGetPayload<{ include: typeof STORED_PROVIDER_INCLUDE }>;

type KeyResolution = { ok: true; apiKey: string } | { ok: false; status: "skipped" | "failed"; reason: string };

/**
 * The API key CLIProxyAPI gets for a stored provider. Keyless providers (e.g. local
 * Ollama, apiKeyHash null by design) get "", so the payload shape stays stable.
 * Rows hashed before encryption landed have no recoverable key: CLIProxyAPI keeps
 * the key its entry already holds until the operator re-enters it.
 */
export function resolveStoredProviderKey(provider: Pick<StoredProvider, "providerId" | "apiKeyHash" | "apiKeyEncrypted">): KeyResolution {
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
  | { action: "upsert"; config: ProxyProviderConfig; key: KeyResolution }
  | { action: "remove"; status: ResyncResult["status"]; reason: string }
  | { action: "leave"; status: "skipped" | "failed"; reason: string };

/**
 * What CLIProxyAPI should hold for one stored provider under its owner's current role.
 * `keepUnresolved` is for the scheduled pass only: there a failed lookup leaves an active entry as held.
 */
async function planProvider(
  provider: StoredProvider,
  prefixIsolation: () => Promise<boolean>,
  knownApiKey: string | undefined,
  keepUnresolved: boolean
): Promise<ProviderPlan> {
  // Rows stored before URL validation existed (or before the owner lost admin)
  // must not reach CLIProxyAPI: validate against the owner's current role.
  const ownerIsAdmin = await isUserAdmin(provider.userId);
  const urlError = await validateProviderEndpointUrls(
    { baseUrl: provider.baseUrl, proxyUrl: provider.proxyUrl },
    ownerIsAdmin
  );
  const unresolved = urlError?.reason === "dns_failed";
  // A failed lookup says nothing about where the host points, so an active entry is evicted like any other
  // URL the guard could not clear. Only the scheduled pass keeps what CLIProxyAPI holds, so a resolver
  // hiccup does not take a working provider away every hour; startup and manual resync still decide.
  if (unresolved && provider.isActive && keepUnresolved) {
    logger.warn({ providerId: provider.providerId, baseUrl: provider.baseUrl }, "Custom provider host did not resolve");
    return { action: "leave", status: "failed", reason: "dns_failed" };
  }
  // An inactive one that merely did not resolve is pushed disabled instead: that sends nothing upstream,
  // keeps its key, and lets a provider be turned off while its host is down.
  if (urlError && (!unresolved || provider.isActive)) {
    logger.warn(
      { providerId: provider.providerId, userId: provider.userId, baseUrl: provider.baseUrl, reason: urlError.message },
      "Evicting custom provider with unsafe URL"
    );
    return { action: "remove", status: "skipped", reason: unresolved ? "dns_failed" : "unsafe_url" };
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

  // CLIProxyAPI is never sent an empty models list. An active row keeps what its entry holds until the
  // exclusions are fixed; an inactive one serves nothing either way, so it carries its stored mappings.
  let models = pushedModels(provider);
  if (models.length === 0) {
    logger.warn({ providerId: provider.providerId, models: provider.models.length }, "Custom provider: exclusions remove every stored model");
    if (provider.isActive) return { action: "leave", status: "skipped", reason: "all_models_excluded" };
    models = provider.models.map(({ upstreamName, alias }) => ({ upstreamName, alias }));
  }

  const key: KeyResolution = knownApiKey !== undefined ? { ok: true, apiKey: knownApiKey } : resolveStoredProviderKey(provider);
  return {
    action: "upsert",
    key,
    config: {
      providerId: provider.providerId,
      prefix,
      baseUrl: provider.baseUrl,
      apiKey: key.ok ? key.apiKey : null,
      proxyUrl: provider.proxyUrl,
      headers: provider.headers as Record<string, string> | null,
      models,
      disabled: !provider.isActive,
    },
  };
}

/** The models CLIProxyAPI gets for a stored provider: its mappings minus those its excluded patterns match. */
export function pushedModels(provider: {
  models: Array<{ upstreamName: string; alias: string }>;
  excludedModels: Array<{ pattern: string }>;
}): Array<{ upstreamName: string; alias: string }> {
  return servedModels(provider.models, provider.excludedModels.map((entry) => entry.pattern)).map(({ upstreamName, alias }) => ({ upstreamName, alias }));
}

/**
 * Makes CLIProxyAPI match the stored providers selected by `where`, under their owners' current roles:
 * safe providers are written with their enabled state, unsafe or unisolatable ones are removed. The rows
 * are read while holding the list lock, so a push always carries the latest stored state and a concurrent
 * push cannot put back an older one. A row whose key the dashboard cannot recover keeps the key its
 * CLIProxyAPI entry holds. One provider failing its checks does not hold back the others.
 * `knownApiKeys` (by providerId) carries keys a request just supplied. `keepUnresolved` leaves an active
 * provider whose host did not resolve as CLIProxyAPI holds it; without it such a provider is evicted.
 */
export function pushStoredProviders(
  where: Prisma.CustomProviderWhereInput,
  knownApiKeys: ReadonlyMap<string, string> = new Map(),
  { keepUnresolved = false }: { keepUnresolved?: boolean } = {}
): Promise<ResyncResult[]> {
  return withProviderListLock(async () => {
    const providers = await prisma.customProvider.findMany({
      where,
      include: STORED_PROVIDER_INCLUDE,
      orderBy: { sortOrder: "asc" },
    });
    if (providers.length === 0) return [];

    // Resolved once, on the first non-admin provider; see lib/providers/model-prefix.ts.
    let prefixIsolation: Promise<boolean> | null = null;
    const ensurePrefixIsolation = () => (prefixIsolation ??= ensureForceModelPrefix());

    const planned: Array<{ provider: StoredProvider; plan: ProviderPlan }> = [];
    for (const provider of providers) {
      try {
        planned.push({ provider, plan: await planProvider(provider, ensurePrefixIsolation, knownApiKeys.get(provider.providerId), keepUnresolved) });
      } catch (err) {
        logger.error({ err, providerId: provider.providerId }, "Custom provider check threw");
        planned.push({ provider, plan: { action: "leave", status: "failed", reason: "check_threw" } });
      }
    }

    const sync = await applyProviderChanges({
      upsert: planned.flatMap(({ plan }) => (plan.action === "upsert" ? [plan.config] : [])),
      remove: planned.flatMap(({ provider, plan }) => (plan.action === "remove" ? [provider.providerId] : [])),
    });

    return planned.map(({ provider, plan }): ResyncResult => {
      const base = { providerId: provider.providerId, name: provider.name };
      if (plan.action === "leave") return { ...base, status: plan.status, reason: plan.reason };
      // An active row that had to be evicted cannot serve, whether or not the removal was confirmed.
      if (plan.action === "remove" && provider.isActive) return { ...base, status: plan.status, reason: plan.reason };
      if (sync.syncStatus !== "ok") return { ...base, status: sync.syncStatus, reason: sync.syncMessage };
      // An evicted inactive row is off, which is all it needs, but was not written.
      if (plan.action === "remove") return { ...base, status: "skipped", reason: plan.reason };
      // Not in CLIProxyAPI and no key to add it with: a disabled row is already off, an active one cannot serve.
      if (!plan.key.ok && sync.absent.includes(provider.providerId) && provider.isActive) {
        return { ...base, status: plan.key.status, reason: plan.key.reason };
      }
      return { ...base, status: "ok" };
    });
  });
}

export async function resyncCustomProviders(userId?: string): Promise<ResyncResult[]> {
  const results = await pushStoredProviders(userId ? { userId } : {});
  const count = (status: ResyncResult["status"]) => results.filter((r) => r.status === status).length;
  logger.info(
    { synced: count("ok"), skipped: count("skipped"), failed: count("failed"), unverified: count("unverified") },
    "Custom provider resync completed"
  );
  return results;
}
