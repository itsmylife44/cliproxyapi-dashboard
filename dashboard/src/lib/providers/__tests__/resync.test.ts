import { describe, it, expect, vi, beforeEach } from "vitest";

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

const syncMock = vi.fn();
const removeMock = vi.fn();
const ensurePrefixMock = vi.fn();
vi.mock("@/lib/providers/custom-provider-sync", () => ({
  syncCustomProviderToProxy: (...args: unknown[]) => syncMock(...args),
  removeCustomProvidersFromProxy: (...args: unknown[]) => removeMock(...args),
  ensureForceModelPrefix: (...args: unknown[]) => ensurePrefixMock(...args),
}));

vi.mock("@/lib/cache", () => ({ invalidateProxyModelsCache: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const policyMock = vi.fn();
vi.mock("@/lib/security/provider-url-policy", () => ({
  getProviderUrlPolicy: (...args: unknown[]) => policyMock(...args),
}));

const validateMock = vi.fn();
vi.mock("@/lib/security/outbound-url", () => ({
  validateProviderEndpointUrls: (...args: unknown[]) => validateMock(...args),
}));

import { resyncCustomProviders } from "@/lib/providers/resync";

function provider(providerId: string, baseUrl: string, userId = "guest-1", prefix: string | null = null) {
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
    models: [{ upstreamName: "m", alias: "m" }],
    excludedModels: [],
  };
}

describe("resyncCustomProviders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    policyMock.mockResolvedValue({ allowLocal: false, allowedLocalHosts: [] });
    syncMock.mockResolvedValue({ syncStatus: "ok" });
    removeMock.mockResolvedValue({ syncStatus: "ok" });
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
      { providerId: "legit", name: "legit", status: "ok", reason: undefined },
      { providerId: "evil", name: "evil", status: "skipped", reason: "unsafe_url" },
    ]);
    expect(syncMock).toHaveBeenCalledTimes(1);
    expect(syncMock.mock.calls[0]?.[0]).toMatchObject({ providerId: "legit", prefix: "legit" });
    expect(removeMock).toHaveBeenCalledWith(["evil"]);
  });

  it("validates each provider against its owner's policy", async () => {
    findManyMock.mockResolvedValue([provider("legit", "https://api.example.com/v1", "owner-42")]);

    await resyncCustomProviders();

    expect(policyMock).toHaveBeenCalledWith("owner-42");
    expect(removeMock).not.toHaveBeenCalled();
  });

  it("forces the providerId prefix on legacy non-admin rows and enables prefix isolation first", async () => {
    findManyMock.mockResolvedValue([provider("guest-gpt", "https://api.example.com/v1", "guest-1", null)]);

    await resyncCustomProviders();

    expect(ensurePrefixMock).toHaveBeenCalledTimes(1);
    expect(ensurePrefixMock.mock.invocationCallOrder[0]).toBeLessThan(syncMock.mock.invocationCallOrder[0] ?? 0);
    expect(updateMock).toHaveBeenCalledWith({ where: { id: "row-guest-gpt" }, data: { prefix: "guest-gpt" } });
    expect(syncMock.mock.calls[0]?.[0]).toMatchObject({ prefix: "guest-gpt" });
  });

  it("keeps an admin provider prefix as configured", async () => {
    findManyMock.mockResolvedValue([provider("admin-or", "https://openrouter.ai/api/v1", "admin-1", "openrouter")]);

    await resyncCustomProviders();

    expect(ensurePrefixMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
    expect(syncMock.mock.calls[0]?.[0]).toMatchObject({ prefix: "openrouter" });
  });

  it("does not push non-admin providers when prefix isolation cannot be enabled", async () => {
    ensurePrefixMock.mockResolvedValue(false);
    findManyMock.mockResolvedValue([
      provider("guest-gpt", "https://api.example.com/v1", "guest-1"),
      provider("admin-or", "https://openrouter.ai/api/v1", "admin-1", "openrouter"),
    ]);

    const results = await resyncCustomProviders();

    expect(results[0]).toMatchObject({ providerId: "guest-gpt", status: "failed", reason: "prefix_isolation_unavailable" });
    expect(syncMock).toHaveBeenCalledTimes(1);
    expect(syncMock.mock.calls[0]?.[0]).toMatchObject({ providerId: "admin-or" });
    expect(removeMock).toHaveBeenCalledWith(["guest-gpt"]);
  });
});
