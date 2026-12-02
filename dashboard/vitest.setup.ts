import { beforeEach } from "vitest";

// Process singletons live on globalThis; vi.resetModules() must also give tests fresh ones.
beforeEach(() => {
  Reflect.deleteProperty(globalThis, "__processSingletons");
});
