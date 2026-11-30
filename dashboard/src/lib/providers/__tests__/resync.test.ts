import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("server-only", () => ({}));

const findManyMock = vi.fn();
vi.mock("@/lib/db", () => ({
  prisma: { customProvider: { findMany: (...args: unknown[]) => findManyMock(...args) } },
}));

vi.mock("@/lib/providers/encrypt", () => ({
  decryptProviderKey: vi.fn(() => "decrypted-key"),
}));

const syncMock = vi.fn();
const removeMock = vi.fn();
vi.mock("@/lib/providers/custom-provider-sync", () => ({
  syncCustomProviderToProxy: (...args: unknown[]) => syncMock(...args),
  removeCustomProvidersFromProxy: (...args: unknown[]) => removeMock(...args),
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

function provider(providerId: string, baseUrl: string, userId = "guest-1") {
  return {
    providerId,
    name: providerId,
    userId,
    baseUrl,
    proxyUrl: null,
    prefix: null,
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
    expect(syncMock.mock.calls[0]?.[0]).toMatchObject({ providerId: "legit" });
    expect(removeMock).toHaveBeenCalledWith(["evil"]);
  });

  it("validates each provider against its owner's policy", async () => {
    findManyMock.mockResolvedValue([provider("legit", "https://api.example.com/v1", "owner-42")]);

    await resyncCustomProviders();

    expect(policyMock).toHaveBeenCalledWith("owner-42");
    expect(removeMock).not.toHaveBeenCalled();
  });
});
