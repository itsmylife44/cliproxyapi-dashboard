import { describe, it, expect, vi, beforeEach } from "vitest";
import type { StoredProvider } from "@/lib/providers/resync";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", () => ({ env: { MANAGEMENT_API_KEY: "mgmt" } }));
vi.mock("@/lib/cache", () => ({ invalidateProxyModelsCache: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const findManyMock = vi.fn();
const updateMock = vi.fn();
vi.mock("@/lib/db", () => ({
  prisma: {
    customProvider: {
      findMany: (...args: unknown[]) => findManyMock(...args),
      update: (...args: unknown[]) => updateMock(...args),
    },
  },
}));

const adminMock = vi.fn();
vi.mock("@/lib/auth/admin", () => ({ isUserAdmin: (...args: unknown[]) => adminMock(...args) }));
vi.mock("@/lib/providers/encrypt", () => ({ decryptProviderKey: vi.fn(() => "decrypted-key") }));

const validateMock = vi.fn();
vi.mock("@/lib/security/outbound-url", () => ({
  validateProviderEndpointUrls: (...args: unknown[]) => validateMock(...args),
}));

import { pushStoredProviders, resyncCustomProviders } from "@/lib/providers/resync";

type Entry = Record<string, unknown>;

/**
 * CLIProxyAPI's openai-compatibility list as the management API serves it, with headers sorted as Go
 * returns maps. `keepsDisabled: false` models a proxy older than v6.9.39, which accepts the field and drops
 * it; `failReadsAfterPut` makes that many GETs after a PUT fail, as when the proxy restarts mid-write.
 */
function fakeProxy(initial: Entry[], options: { keepsDisabled?: boolean; prefixOk?: boolean; failReadsAfterPut?: number } = {}) {
  let list = initial;
  let failingReads = 0;
  const puts: Entry[][] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/force-model-prefix")) return new Response(null, { status: options.prefixOk === false ? 500 : 200 });
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as Entry[];
      puts.push(body);
      list = body.map((entry) => {
        const headers = entry.headers as Record<string, string> | undefined;
        const sorted = headers ? Object.fromEntries(Object.entries(headers).sort(([a], [b]) => a.localeCompare(b))) : undefined;
        return { ...entry, headers: sorted, ...(options.keepsDisabled === false ? { disabled: undefined } : {}) };
      });
      failingReads = options.failReadsAfterPut ?? 0;
      return new Response("{}", { status: 200 });
    }
    if (failingReads > 0) {
      failingReads--;
      throw new TypeError("fetch failed");
    }
    return new Response(JSON.stringify({ "openai-compatibility": list }), { status: 200 });
  }));
  return { puts, list: () => list };
}

function provider(providerId: string, overrides: Partial<StoredProvider> = {}): StoredProvider {
  return {
    id: `row-${providerId}`,
    providerId,
    name: providerId,
    userId: "guest-1",
    baseUrl: "https://api.example.com/v1",
    proxyUrl: null,
    prefix: providerId,
    headers: {},
    apiKeyHash: "hash",
    apiKeyEncrypted: "enc",
    isActive: true,
    sortOrder: 0,
    models: [{ upstreamName: "m", alias: "m" }],
    excludedModels: [],
    ...overrides,
  } as StoredProvider;
}

function held(providerId: string, extra: Entry = {}): Entry {
  return { name: providerId, prefix: providerId, "base-url": "https://api.example.com/v1", "api-key-entries": [{ "api-key": "held-key" }], models: [], ...extra };
}

beforeEach(() => {
  vi.clearAllMocks();
  adminMock.mockImplementation(async (userId: string) => userId.startsWith("admin"));
  updateMock.mockResolvedValue({});
  validateMock.mockImplementation(async (input: { baseUrl: string }) =>
    input.baseUrl.includes("docker-proxy")
      ? { reason: "private_host", message: "Base URL rejected" }
      : input.baseUrl.includes("unresolvable")
        ? { reason: "dns_failed", message: "Base URL rejected: Could not resolve hostname" }
        : null
  );
});

describe("resyncCustomProviders", () => {
  it("evicts providers with unsafe URLs and keeps entries the dashboard does not own", async () => {
    const proxy = fakeProxy([held("evil"), { name: "operator-added", "base-url": "https://x" }]);
    findManyMock.mockResolvedValue([provider("legit"), provider("evil", { baseUrl: "http://docker-proxy:2375/v1" })]);

    const results = await resyncCustomProviders();

    expect(results).toEqual([
      { providerId: "legit", name: "legit", status: "ok" },
      { providerId: "evil", name: "evil", status: "skipped", reason: "unsafe_url" },
    ]);
    expect(proxy.list().map((e) => e.name)).toEqual(["operator-added", "legit"]);
  });

  it("forces the providerId prefix on legacy non-admin rows", async () => {
    const proxy = fakeProxy([]);
    findManyMock.mockResolvedValue([provider("guest-gpt", { prefix: null })]);

    await resyncCustomProviders();

    expect(updateMock).toHaveBeenCalledWith({ where: { id: "row-guest-gpt" }, data: { prefix: "guest-gpt" } });
    expect(proxy.list()[0]).toMatchObject({ name: "guest-gpt", prefix: "guest-gpt" });
  });

  it("removes non-admin providers when prefix isolation cannot be enabled", async () => {
    const proxy = fakeProxy([held("guest-gpt")], { prefixOk: false });
    findManyMock.mockResolvedValue([provider("guest-gpt"), provider("admin-or", { userId: "admin-1", prefix: "openrouter" })]);

    const results = await resyncCustomProviders();

    expect(results[0]).toMatchObject({ providerId: "guest-gpt", status: "failed", reason: "prefix_isolation_unavailable" });
    expect(proxy.list().map((e) => e.name)).toEqual(["admin-or"]);
  });
});

describe("pushStoredProviders", () => {
  it("keeps a disabled provider and its key in CLIProxyAPI with the native flag", async () => {
    const proxy = fakeProxy([held("off")]);
    findManyMock.mockResolvedValue([provider("off", { isActive: false })]);

    const [result] = await pushStoredProviders({});

    expect(result).toMatchObject({ status: "ok" });
    expect(proxy.list()).toEqual([expect.objectContaining({ name: "off", disabled: true, "api-key-entries": [{ "api-key": "decrypted-key" }] })]);
  });

  it("disables and re-enables a provider whose key the dashboard cannot recover, keeping the key CLIProxyAPI holds", async () => {
    const proxy = fakeProxy([held("legacy", { priority: 3 })]);

    findManyMock.mockResolvedValue([provider("legacy", { isActive: false, apiKeyEncrypted: null })]);
    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "ok" });
    expect(proxy.list()[0]).toMatchObject({ disabled: true, "api-key-entries": [{ "api-key": "held-key" }], priority: 3 });

    findManyMock.mockResolvedValue([provider("legacy", { isActive: true, apiKeyEncrypted: null })]);
    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "ok" });
    expect(proxy.list()[0]).toMatchObject({ disabled: false, "api-key-entries": [{ "api-key": "held-key" }], priority: 3 });
  });

  it("reports an active provider CLIProxyAPI lacks and the dashboard has no key for as skipped", async () => {
    const proxy = fakeProxy([]);
    findManyMock.mockResolvedValue([provider("legacy", { apiKeyEncrypted: null })]);

    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "skipped", reason: "no_encrypted_key" });
    expect(proxy.puts).toEqual([]);
  });

  it("fails when CLIProxyAPI drops the disabled flag (older than v6.9.39)", async () => {
    fakeProxy([held("p")], { keepsDisabled: false });
    findManyMock.mockResolvedValue([provider("p", { isActive: false })]);

    const [result] = await pushStoredProviders({});

    expect(result).toMatchObject({ status: "failed" });
    expect(result?.reason).toContain("still enabled");
  });

  it("collapses duplicate entries with the provider's name into one", async () => {
    const proxy = fakeProxy([held("dup"), held("other"), held("dup")]);
    findManyMock.mockResolvedValue([provider("dup", { isActive: false })]);

    await pushStoredProviders({});

    expect(proxy.list().map((e) => [e.name, e.disabled])).toEqual([["dup", true], ["other", undefined]]);
  });

  it("serializes concurrent pushes so a stale list never overwrites a newer change", async () => {
    const proxy = fakeProxy([held("a"), held("b")]);
    findManyMock.mockImplementation(async ({ where }: { where: { id: string } }) => [
      provider(where.id, { isActive: where.id !== "b" }),
    ]);

    await Promise.all([pushStoredProviders({ id: "a" }), pushStoredProviders({ id: "b" })]);

    expect(proxy.list().find((e) => e.name === "b")).toMatchObject({ disabled: true });
  });

  it("writes nothing when CLIProxyAPI already holds the stored state", async () => {
    const proxy = fakeProxy([
      { name: "p", disabled: false, prefix: "p", "base-url": "https://api.example.com/v1", "api-key-entries": [{ "api-key": "decrypted-key", "auth-index": "x1" }], models: [{ name: "m", alias: "m" }], "auth-index": "y" },
    ]);
    findManyMock.mockResolvedValue([provider("p")]);

    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "ok" });
    expect(proxy.puts).toEqual([]);
  });

  it("writes nothing for an unchanged provider whose headers CLIProxyAPI returns in another order", async () => {
    const proxy = fakeProxy([]);
    findManyMock.mockResolvedValue([provider("p", { headers: { "X-Z": "1", "X-A": "2" } })]);

    await pushStoredProviders({});
    await pushStoredProviders({});

    expect(proxy.puts).toHaveLength(1);
  });

  it("confirms a write whose first read-back fails", async () => {
    const proxy = fakeProxy([held("p")], { failReadsAfterPut: 1 });
    findManyMock.mockResolvedValue([provider("p", { isActive: false })]);

    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "ok" });
    expect(proxy.list()[0]).toMatchObject({ disabled: true });
  });

  it("reports a write it cannot read back as unverified, not failed", async () => {
    const proxy = fakeProxy([held("p")], { failReadsAfterPut: 2 });
    findManyMock.mockResolvedValue([provider("p", { isActive: false })]);

    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "unverified" });
    expect(proxy.list()[0]).toMatchObject({ disabled: true });
  });

  it("does not report evicting a disabled provider with an unsafe URL as synced", async () => {
    const proxy = fakeProxy([held("evil")]);
    findManyMock.mockResolvedValue([provider("evil", { isActive: false, baseUrl: "http://docker-proxy:2375/v1" })]);

    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "skipped", reason: "unsafe_url" });
    expect(proxy.list()).toEqual([]);
  });

  it("never pushes an empty models list when exclusions remove every mapping", async () => {
    const proxy = fakeProxy([held("p", { models: [{ name: "m", alias: "m" }] })]);
    findManyMock.mockResolvedValue([provider("p", { excludedModels: [{ pattern: "*" }] as StoredProvider["excludedModels"] })]);

    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "skipped", reason: "all_models_excluded" });
    expect(proxy.puts).toEqual([]);
  });

  it("evicts an active provider whose host did not resolve, as for any URL the guard could not clear", async () => {
    const proxy = fakeProxy([held("flaky")]);
    findManyMock.mockResolvedValue([provider("flaky", { baseUrl: "https://unresolvable.example.com/v1" })]);

    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "skipped", reason: "dns_failed" });
    expect(proxy.list()).toEqual([]);
  });

  it("leaves a provider whose host did not resolve as CLIProxyAPI holds it on the scheduled pass", async () => {
    const proxy = fakeProxy([held("flaky")]);
    findManyMock.mockResolvedValue([provider("flaky", { baseUrl: "https://unresolvable.example.com/v1" })]);

    expect((await pushStoredProviders({}, new Map(), { keepUnresolved: true }))[0]).toMatchObject({ status: "failed", reason: "dns_failed" });
    expect(proxy.list()).toEqual([held("flaky")]);
  });

  it("keeps a disabled provider whose host did not resolve, with its legacy key, so it can be turned off during an outage", async () => {
    const proxy = fakeProxy([held("flaky")]);
    findManyMock.mockResolvedValue([provider("flaky", { isActive: false, apiKeyEncrypted: null, baseUrl: "https://unresolvable.example.com/v1" })]);

    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "ok" });
    expect(proxy.list()).toEqual([expect.objectContaining({ name: "flaky", disabled: true, "api-key-entries": [{ "api-key": "held-key" }] })]);
  });

  it("keeps a disabled provider whose exclusions match every model, with its stored mappings", async () => {
    const proxy = fakeProxy([held("p", { models: [{ name: "m", alias: "m" }] })]);
    findManyMock.mockResolvedValue([
      provider("p", { isActive: false, excludedModels: [{ pattern: "*" }] as StoredProvider["excludedModels"] }),
    ]);

    expect((await pushStoredProviders({}))[0]).toMatchObject({ status: "ok" });
    expect(proxy.list()).toEqual([expect.objectContaining({ name: "p", disabled: true })]);
    expect(proxy.list()[0]?.models).not.toHaveLength(0);
  });
});
