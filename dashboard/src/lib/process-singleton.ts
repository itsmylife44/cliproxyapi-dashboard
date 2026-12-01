const registry = globalThis as typeof globalThis & { __processSingletons?: Map<string, unknown> };

/**
 * One instance per Node process. Next.js bundles instrumentation (the scheduler) and route
 * handlers as separate module graphs, so plain module-level state exists twice in production:
 * the scheduler would invalidate caches and hold locks the routes never see.
 */
export function processSingleton<T>(key: string, create: () => T): T {
  const store = (registry.__processSingletons ??= new Map());
  if (!store.has(key)) store.set(key, create());
  return store.get(key) as T;
}
