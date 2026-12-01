import { processSingleton } from "@/lib/process-singleton";

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

export class LRUCache<T> {
  private cache = new Map<string, CacheEntry<T>>();
  private maxSize: number;
  private cleanupIntervalId: ReturnType<typeof setInterval> | null = null;

  constructor(maxSize = 100, cleanupIntervalMs = 60_000) {
    this.maxSize = maxSize;
    this.cleanupIntervalId = setInterval(() => this.cleanup(), cleanupIntervalMs);
  }

  destroy(): void {
    if (this.cleanupIntervalId) {
      clearInterval(this.cleanupIntervalId);
      this.cleanupIntervalId = null;
    }
  }

  get(key: string): T | null {
    const entry = this.cache.get(key);
    if (!entry) return null;

    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }

    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number): void {
    const existingEntry = this.cache.has(key);
    
    if (!existingEntry && this.cache.size >= this.maxSize) {
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) {
        this.cache.delete(firstKey);
      }
    }

    if (existingEntry) {
      this.cache.delete(key);
    }
    
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  invalidate(key: string): void {
    this.cache.delete(key);
  }

  invalidatePattern(pattern: RegExp): void {
    for (const key of this.cache.keys()) {
      if (pattern.test(key)) {
        this.cache.delete(key);
      }
    }
  }

  invalidateAll(): void {
    this.cache.clear();
  }

  cleanup(): void {
    const now = Date.now();
    for (const [key, entry] of this.cache.entries()) {
      if (now > entry.expiresAt) {
        this.cache.delete(key);
      }
    }
  }

  get size(): number {
    return this.cache.size;
  }
}

const cache = <T>(name: string, maxSize: number) => processSingleton(`cache:${name}`, () => new LRUCache<T>(maxSize));

export const usageCache = cache<unknown>("usage", 50);
export const proxyModelsCache = cache<unknown>("proxy-models", 50);
export const updateCheckCache = cache<unknown>("update-check", 10);
export const quotaCache = cache<unknown>("quota", 10);
export const quotaAccountCache = cache<unknown>("quota-account", 100);
export const quotaHistoryCache = cache<unknown>("quota-history", 100);
export const modelsDevCache = cache<unknown>("models-dev", 10);

export const CACHE_TTL = {
  USAGE: 30_000,
  PROXY_MODELS: 300_000,
  VERSION_CHECK: 1_800_000,
  GITHUB_BUILD_STATUS: 600_000,
  DOCKER_HUB_TAGS: 900_000,
  QUOTA: 120_000,
  QUOTA_PREVIOUS: 15 * 60_000,
  QUOTA_ACCOUNT: 120_000,
  QUOTA_HISTORY: 60_000,
  MODELS_DEV: 3_600_000,
} as const;

export const CACHE_KEYS = {
  usage: (userId: string) => `usage:${userId}`,
  proxyModels: (proxyUrl: string, apiKey: string) => `proxy-models:${proxyUrl}:${apiKey.slice(-8)}`,
  modelsDev: () => "models-dev-limits",
  quotaAccount: (authIndex: string) => `quota:account:${authIndex}`,
  quotaHistory: (authIndex: string) => `quota:history:${authIndex}`,
} as const;

export function invalidateUsageCaches(): void {
  usageCache.invalidatePattern(/^usage:/);
}

/** Clears everything derived from the proxy's provider set: model list and quota accounts. */
export function invalidateProviderSetCaches(): void {
  proxyModelsCache.invalidatePattern(/^proxy-models:/);
  quotaCache.invalidateAll();
  quotaAccountCache.invalidateAll();
}

export function invalidateQuotaHistoryCaches(authIndices?: string[]): void {
  if (!authIndices) {
    quotaHistoryCache.invalidateAll();
    return;
  }
  for (const authIndex of authIndices) {
    quotaHistoryCache.invalidate(CACHE_KEYS.quotaHistory(authIndex));
  }
}
