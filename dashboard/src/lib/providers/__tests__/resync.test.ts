import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ProxyProviderConfig } from "@/lib/providers/custom-provider-sync";

vi.mock("server-only", () => ({}));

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
vi.mock("@/lib/auth/admin", () => ({
  isUserAdmin: (...args: unknown[]) => adminMock(...args),
}));

vi.mock("@/lib/providers/encrypt", () => ({
  decryptProviderKey: vi.fn(() => "decrypted-key"),
}));

const applyMock = vi.fn();
const ensurePrefixMock = vi.fn();
vi.mock("@/lib/providers/custom-provider-sync", () => ({
  applyProviderChanges: (...args: unknown[]) => applyMock(...args),
  ensureForceModelPrefix: (...args: unknown[]) => ensurePrefixMock(...args),
}));

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const validateMock = vi.fn();
vi.mock("@/lib/security/outbound-url", () => ({
  validateProviderEndpointUrls: (...args: unknown[]) => validateMock(...args),
}));

import { pushStoredProviders, resyncCustomProviders, type StoredProvider } from "@/lib/providers/resync";

function provider(providerId: string, baseUrl: string, userId = "guest-1", prefix: string | null = null, overrides: Partial<StoredProvider> = {}) {
  return {
    id: `row-${providerId}`,
    providerId,
    name: providerId,
    userId,
    baseUrl,
    proxyUrl: null,
    prefix,
    headers: {},
    apiKeyHash: "hash",
    apiKeyEncrypted: "enc",
    isActive: true,
    models: [{ upstreamName: "m", alias: "m" }],
    excludedModels: [],
    ...overrides,
  } as StoredProvider;
}

function applied(): { upsert: ProxyProviderConfig[]; remove: string[] } {
  return applyMock.mock.calls[0]?.[0];
}

describe("resyncCustomProviders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyMock.mockResolvedValue({ syncStatus: "ok" });
    ensurePrefixMock.mockResolvedValue(true);
    adminMock.mockImplementation(async (userId: string) => userId.startsWith("admin"));
    updateMock.mockResolvedValue({});
    validateMock.mockImplementation(async (input: { baseUrl: string }) =>
      input.baseUrl.includes("docker-proxy") ? "Base URL rejected: Cannot connect to private or localhost addresses" : null
    );
  });

  it("skips providers with unsafe URLs and evicts them from CLIProxyAPI", async () => {
    findManyMock.mockResolvedValue([
      provider("legit", "https://api.example.com/v1"),
      provider("evil", "http://docker-proxy:2375/containers/create?x="),
    ]);

    const results = await resyncCustomProviders();

    expect(results).toEqual([
      { providerId: "legit", name: "legit", status: "ok" },
      { providerId: "evil", name: "evil", status: "skipped", reason: "unsafe_url" },
    ]);
    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(applied().upsert).toEqual([expect.objectContaining({ providerId: "legit", prefix: "legit" })]);
    expect(applied().remove).toEqual(["evil"]);
  });

  it("validates each provider against its owner's role", async () => {
    findManyMock.mockResolvedValue([
      provider("guest", "https://api.example.com/v1", "guest-1"),
      provider("admin-local", "http://host.docker.internal:11434/v1", "admin-1", "ollama"),
    ]);

    await resyncCustomProviders();

    expect(validateMock.mock.calls.map((call) => call[1])).toEqual([false, true]);
    expect(applied().remove).toEqual([]);
  });

  it("forces the providerId prefix on legacy non-admin rows and enables prefix isolation first", async () => {
    findManyMock.mockResolvedValue([provider("guest-gpt", "https://api.example.com/v1", "guest-1", null)]);

    await resyncCustomProviders();

    expect(ensurePrefixMock).toHaveBeenCalledTimes(1);
    expect(ensurePrefixMock.mock.invocationCallOrder[0]).toBeLessThan(applyMock.mock.invocationCallOrder[0] ?? 0);
    expect(updateMock).toHaveBeenCalledWith({ where: { id: "row-guest-gpt" }, data: { prefix: "guest-gpt" } });
    expect(applied().upsert[0]).toMatchObject({ prefix: "guest-gpt" });
  });

  it("keeps an admin provider prefix as configured", async () => {
    findManyMock.mockResolvedValue([provider("admin-or", "https://openrouter.ai/api/v1", "admin-1", "openrouter")]);

    await resyncCustomProviders();

    expect(ensurePrefixMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(applied().upsert[0]).toMatchObject({ prefix: "openrouter" });
  });

  it("does not push non-admin providers when prefix isolation cannot be enabled", async () => {
    ensurePrefixMock.mockResolvedValue(false);
    findManyMock.mockResolvedValue([
      provider("guest-gpt", "https://api.example.com/v1", "guest-1"),
      provider("admin-or", "https://openrouter.ai/api/v1", "admin-1", "openrouter"),
    ]);

    const results = await resyncCustomProviders();

    expect(results[0]).toMatchObject({ providerId: "guest-gpt", status: "failed", reason: "prefix_isolation_unavailable" });
    expect(applied().upsert.map((c) => c.providerId)).toEqual(["admin-or"]);
    expect(applied().remove).toEqual(["guest-gpt"]);
  });
});

describe("pushStoredProviders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyMock.mockResolvedValue({ syncStatus: "ok" });
    ensurePrefixMock.mockResolvedValue(true);
    adminMock.mockImplementation(async (userId: string) => userId.startsWith("admin"));
    validateMock.mockResolvedValue(null);
  });

  it("removes a disabled provider from CLIProxyAPI without checking or pushing it", async () => {
    const results = await pushStoredProviders([provider("off", "https://api.example.com/v1", "guest-1", "off", { isActive: false })]);

    expect(validateMock).not.toHaveBeenCalled();
    expect(applied()).toEqual({ upsert: [], remove: ["off"] });
    expect(results[0]).toMatchObject({ status: "ok", reason: "inactive" });
  });

  it("still syncs the other providers when one provider's checks throw", async () => {
    validateMock.mockImplementation(async (input: { baseUrl: string }) => {
      if (input.baseUrl.includes("broken")) throw new Error("DNS exploded");
      return null;
    });

    const results = await pushStoredProviders([
      provider("broken", "https://broken.example.com/v1"),
      provider("fine", "https://api.example.com/v1"),
    ]);

    expect(results.map((r) => [r.providerId, r.status])).toEqual([["broken", "failed"], ["fine", "ok"]]);
    expect(applied().upsert.map((c) => c.providerId)).toEqual(["fine"]);
    expect(applied().remove).toEqual([]);
  });

  it("reports every applied provider as failed when CLIProxyAPI rejects the change", async () => {
    applyMock.mockResolvedValue({ syncStatus: "failed", syncMessage: "unreachable" });

    const results = await pushStoredProviders([provider("p", "https://api.example.com/v1")]);

    expect(results[0]).toMatchObject({ status: "failed", reason: "unreachable" });
  });
});
