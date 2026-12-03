import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "@/lib/env";
import { getManagementUrl } from "@/lib/management-url";
import { logger } from "@/lib/logger";
import { invalidateProxyModelsCache } from "@/lib/cache";
import { stableStringify } from "@/lib/utils";
import { providerMutex } from "@/lib/providers/management-api";
import { PROVIDER, PROVIDER_ENDPOINT } from "@/lib/providers/constants";

const FETCH_TIMEOUT_MS = 10_000;
const LIST_ENDPOINT = PROVIDER_ENDPOINT[PROVIDER.OPENAI_COMPAT];

async function fetchWithTimeout(url: string, options: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { ...options, signal: controller.signal, cache: "no-store" });
  } finally {
    clearTimeout(timeoutId);
  }
}

const lockHeld = new AsyncLocalStorage<true>();

/**
 * Serializes every writer of CLIProxyAPI's openai-compatibility list (including api-key-ops, which
 * takes the same key), so no read-modify-write can put back a list another writer already changed.
 * Reentrant within one async call chain: a caller may hold it across its database write and push.
 */
export async function withProviderListLock<T>(run: () => Promise<T>): Promise<T> {
  if (lockHeld.getStore()) return run();
  const release = await providerMutex.acquire(LIST_ENDPOINT);
  try {
    return await lockHeld.run(true, run);
  } finally {
    release();
  }
}

export interface ProxyProviderConfig {
  providerId: string;
  prefix: string | null;
  baseUrl: string;
  /** Null when the dashboard cannot recover the key: the entry CLIProxyAPI holds keeps its own. */
  apiKey: string | null;
  proxyUrl: string | null;
  headers: Record<string, string> | null;
  models: Array<{ upstreamName: string; alias: string }>;
  disabled: boolean;
}

export interface SyncResult {
  /** `unverified`: the write was sent but CLIProxyAPI's list could not be read to confirm it. */
  syncStatus: "ok" | "failed" | "unverified";
  syncMessage?: string;
}

type ManagementProviderEntry = Record<string, unknown> & { name?: unknown };

function isManagementProviderEntry(value: unknown): value is ManagementProviderEntry {
  return typeof value === "object" && value !== null;
}

function withProxyUrl(keyEntry: unknown, proxyUrl: string | null): unknown {
  if (!isManagementProviderEntry(keyEntry)) return keyEntry;
  return { ...keyEntry, "proxy-url": proxyUrl ?? undefined };
}

/**
 * The entry CLIProxyAPI gets: the dashboard's fields over the entry it already holds, so fields the
 * dashboard does not manage (priority, cooling, retries) keep whatever the operator set.
 */
function toManagementEntry(config: ProxyProviderConfig, held: ManagementProviderEntry | undefined): ManagementProviderEntry {
  const heldKeys = Array.isArray(held?.["api-key-entries"]) ? held["api-key-entries"] : [];
  return {
    ...held,
    name: config.providerId,
    prefix: config.prefix ?? undefined,
    "base-url": config.baseUrl,
    // The held entries carry fields CLIProxyAPI adds (auth-index); they are reused while the key is unchanged.
    "api-key-entries": config.apiKey === null || (heldKeys.length === 1 && isManagementProviderEntry(heldKeys[0]) && heldKeys[0]["api-key"] === config.apiKey)
      ? heldKeys.map((entry) => withProxyUrl(entry, config.proxyUrl))
      : [withProxyUrl({ "api-key": config.apiKey }, config.proxyUrl)],
    models: config.models.map((m) => ({ name: m.upstreamName, alias: m.alias })),
    headers: config.headers && Object.keys(config.headers).length > 0 ? config.headers : undefined,
    disabled: config.disabled,
  };
}

function entryName(entry: ManagementProviderEntry): string | undefined {
  return typeof entry.name === "string" ? entry.name : undefined;
}

async function readProviderList(secretKey: string): Promise<ManagementProviderEntry[] | null> {
  const res = await fetchWithTimeout(`${getManagementUrl()}${LIST_ENDPOINT}`, {
    headers: { Authorization: `Bearer ${secretKey}` },
  });
  if (!res.ok) {
    await res.body?.cancel();
    logger.error({ status: res.status }, "Failed to read openai-compatibility from Management API");
    return null;
  }
  const configData = (await res.json()) as Record<string, unknown>;
  const list = configData["openai-compatibility"];
  return Array.isArray(list) ? list.filter(isManagementProviderEntry) : [];
}

/** Read-back after a write: retried once, since an unreadable list says nothing about the write. */
async function readBackProviderList(secretKey: string): Promise<ManagementProviderEntry[] | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const list = await readProviderList(secretKey);
      if (list) return list;
    } catch (err) {
      logger.warn({ err, attempt }, "Failed to read back openai-compatibility");
    }
  }
  return null;
}

/**
 * One locked read-modify-write of the list. `edit` returns the next list, written only when it differs;
 * `verify` checks the list CLIProxyAPI holds afterwards and names what it did not keep. A PUT that
 * errors without an answer (timeout, dropped connection) may still have applied, so its outcome is
 * read back like a successful one; only an unreadable result is `unverified`.
 */
async function editProviderList(
  edit: (current: ManagementProviderEntry[]) => ManagementProviderEntry[],
  verify: (after: ManagementProviderEntry[]) => string | null
): Promise<SyncResult> {
  const secretKey = env.MANAGEMENT_API_KEY;
  if (!secretKey) {
    return { syncStatus: "failed", syncMessage: "Backend sync unavailable - management API key not configured" };
  }
  return withProviderListLock(async () => {
    let current: ManagementProviderEntry[] | null;
    try {
      current = await readProviderList(secretKey);
    } catch (err) {
      logger.error({ err }, "Failed to read openai-compatibility from Management API");
      return { syncStatus: "failed", syncMessage: "Backend sync failed - CLIProxyAPI unreachable" };
    }
    if (!current) return { syncStatus: "failed", syncMessage: "Backend sync failed - CLIProxyAPI config could not be read" };
    const next = edit(current);
    // Key-order independent: CLIProxyAPI returns maps (headers) sorted, so an unchanged list is never rewritten.
    const currentJson = stableStringify(current);
    if (stableStringify(next) === currentJson) return { syncStatus: "ok" };

    let putError: unknown = null;
    try {
      const putRes = await fetchWithTimeout(`${getManagementUrl()}${LIST_ENDPOINT}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${secretKey}` },
        body: JSON.stringify(next),
      });
      if (!putRes.ok) {
        const errorBody = await putRes.text().catch(() => "unreadable");
        logger.error({ status: putRes.status, errorBody }, "Management API rejected openai-compatibility update");
        return { syncStatus: "failed", syncMessage: "Backend sync failed - CLIProxyAPI rejected the change" };
      }
    } catch (err) {
      putError = err;
      logger.warn({ err }, "openai-compatibility update got no answer; reading back its outcome");
    }
    invalidateProxyModelsCache();

    const after = await readBackProviderList(secretKey);
    if (!after) {
      logger.error({ putError }, "openai-compatibility update could not be confirmed");
      return { syncStatus: "unverified", syncMessage: "CLIProxyAPI did not confirm the change; it may or may not have been applied" };
    }
    if (putError && stableStringify(after) === currentJson) {
      return { syncStatus: "failed", syncMessage: "Backend sync failed - CLIProxyAPI unreachable" };
    }
    const mismatch = verify(after);
    if (mismatch) {
      logger.error({ mismatch }, "CLIProxyAPI did not keep the openai-compatibility change");
      return { syncStatus: "failed", syncMessage: `Backend sync failed - CLIProxyAPI did not keep the change (${mismatch})` };
    }
    return { syncStatus: "ok" };
  });
}

export interface ProviderChangeResult extends SyncResult {
  /** Upserted providers without a known key that CLIProxyAPI does not hold, so nothing could be written. */
  absent: string[];
}

/**
 * Applies provider changes to CLIProxyAPI's openai-compatibility list in one locked read-modify-write.
 * An upserted provider replaces every entry with its name by one entry at the first one's position
 * (appended when new, or skipped as absent when its key is unknown); removed providers lose every entry
 * with their name. CLIProxyAPI's list is read back, so a dropped `disabled` (a proxy older than v6.9.39)
 * or a surviving duplicate fails the change instead of reporting it applied.
 */
export async function applyProviderChanges(changes: {
  upsert?: ProxyProviderConfig[];
  remove?: string[];
}): Promise<ProviderChangeResult> {
  const upserts = new Map((changes.upsert ?? []).map((config) => [config.providerId, config]));
  const removals = new Set(changes.remove ?? []);
  const absent: string[] = [];
  if (upserts.size === 0 && removals.size === 0) return { syncStatus: "ok", absent };

  const result = await editProviderList(
    (current) => {
      absent.length = 0;
      const placed = new Set<string>();
      const next: ManagementProviderEntry[] = [];
      for (const entry of current) {
        const name = entryName(entry);
        const config = name === undefined ? undefined : upserts.get(name);
        if (name !== undefined && config) {
          if (!placed.has(name)) next.push(toManagementEntry(config, entry));
          placed.add(name);
        } else if (name === undefined || !removals.has(name)) {
          next.push(entry);
        }
      }
      for (const [name, config] of upserts) {
        if (placed.has(name)) continue;
        if (config.apiKey === null) absent.push(name);
        else next.push(toManagementEntry(config, undefined));
      }
      return next;
    },
    (after) => {
      for (const name of removals) {
        if (after.some((entry) => entryName(entry) === name)) return `${name} is still present`;
      }
      for (const [name, config] of upserts) {
        if (absent.includes(name)) continue;
        const held = after.filter((entry) => entryName(entry) === name);
        if (held.length !== 1) return `${name} has ${held.length} entries`;
        if ((held[0]?.disabled === true) !== config.disabled) {
          return `${name} is ${config.disabled ? "still enabled" : "still disabled"}`;
        }
      }
      return null;
    }
  );
  return { ...result, absent };
}

/** Moves the named entries to the front of the list in the given order; the rest keep their order. */
export function reorderProviderEntries(providerIds: string[]): Promise<SyncResult> {
  const rank = new Map(providerIds.map((id, index) => [id, index]));
  const position = (entry: ManagementProviderEntry) => {
    const name = entryName(entry);
    return name === undefined ? undefined : rank.get(name);
  };
  return editProviderList(
    (current) => {
      const ordered = current.filter((entry) => position(entry) !== undefined)
        .sort((a, b) => (position(a) ?? 0) - (position(b) ?? 0));
      return [...ordered, ...current.filter((entry) => position(entry) === undefined)];
    },
    (after) => {
      const order = after.flatMap((entry) => position(entry) ?? []);
      return order.every((value, index) => index === 0 || (order[index - 1] ?? 0) <= value) ? null : "the order was not kept";
    }
  );
}

/**
 * Ensure CLIProxyAPI runs with `force-model-prefix: true`, so a provider with a
 * prefix only serves `<prefix>/<model>` and never unprefixed model names. This
 * is what keeps non-admin custom providers from capturing other users' traffic
 * (see lib/providers/model-prefix.ts). Returns false when it cannot be confirmed.
 */
export async function ensureForceModelPrefix(): Promise<boolean> {
  const managementUrl = getManagementUrl();
  const secretKey = env.MANAGEMENT_API_KEY;
  if (!secretKey) return false;

  try {
    const res = await fetchWithTimeout(`${managementUrl}/force-model-prefix`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${secretKey}`
      },
      body: JSON.stringify({ value: true })
    });
    if (!res.ok) {
      await res.body?.cancel();
      logger.error({ status: res.status }, "Failed to enable force-model-prefix on CLIProxyAPI");
      return false;
    }
    await res.body?.cancel();
    return true;
  } catch (err) {
    logger.error({ err }, "Failed to enable force-model-prefix on CLIProxyAPI");
    return false;
  }
}
