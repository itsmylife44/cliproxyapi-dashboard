import { describe, it, expect, vi, beforeEach } from "vitest";
import type * as ModelDiscovery from "@/lib/providers/model-discovery";
import type { StoredProvider } from "@/lib/providers/resync";

vi.mock("server-only", () => ({}));

const findManyMock = vi.fn();
const tx = {
  customProviderModel: { deleteMany: vi.fn() },
  customProvider: { update: vi.fn() },
};
vi.mock("@/lib/db", () => ({
  prisma: {
    customProvider: { findMany: (...args: unknown[]) => findManyMock(...args), update: vi.fn() },
    $transaction: (run: (client: typeof tx) => unknown) => run(tx),
  },
}));

vi.mock("@/lib/auth/admin", () => ({ isUserAdmin: vi.fn(async (userId: string) => userId.startsWith("admin")) }));
vi.mock("@/lib/providers/encrypt", () => ({ decryptProviderKey: vi.fn(() => "decrypted-key") }));

const syncMock = vi.fn();
const removeMock = vi.fn();
vi.mock("@/lib/providers/custom-provider-sync", () => ({
  syncCustomProviderToProxy: (...args: unknown[]) => syncMock(...args),
  removeCustomProvidersFromProxy: (...args: unknown[]) => removeMock(...args),
  ensureForceModelPrefix: vi.fn(async () => true),
}));

vi.mock("@/lib/cache", () => ({ invalidateProviderSetCaches: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/security/outbound-url", () => ({
  validateProviderEndpointUrls: vi.fn(async ({ proxyUrl }: { proxyUrl: string | null }) =>
    proxyUrl?.includes("docker-proxy") ? "Proxy URL rejected" : null
  ),
}));

vi.mock("@/lib/providers/model-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelDiscovery>()),
  listProviderModels: vi.fn(async () => ({ ok: true, modelIds: ["m", "new-model"] })),
}));

import { runModelAutoDiscovery } from "@/lib/providers/model-auto-discovery";

function stored(providerId: string, overrides: Partial<StoredProvider> = {}): StoredProvider {
  return ({
    id: `row-${providerId}`,
    providerId,
    name: providerId,
    userId: "guest-1",
    baseUrl: "https://api.example.com/v1",
    proxyUrl: null,
    prefix: "attacker-chosen",
    headers: null,
    apiKeyHash: "hash",
    apiKeyEncrypted: "enc",
    isActive: true,
    models: [{ upstreamName: "m", alias: "m" }],
    excludedModels: [],
    ...overrides,
  }) as StoredProvider;
}

describe("runModelAutoDiscovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    syncMock.mockResolvedValue({ syncStatus: "ok" });
    removeMock.mockResolvedValue({ syncStatus: "ok" });
    tx.customProvider.update.mockImplementation(async ({ where, data }) => {
      const rows = (await findManyMock.mock.results[0]?.value) as StoredProvider[];
      const original = rows.find((p) => p.id === where.id)!;
      return { ...original, models: data.models.create };
    });
  });

  it("pushes changed providers only through the owner-role checks resync applies", async () => {
    findManyMock.mockResolvedValue([
      stored("guest-ok"),
      stored("guest-unsafe-proxy", { proxyUrl: "http://docker-proxy:2375" }),
      stored("guest-legacy-key", { apiKeyEncrypted: null }),
    ]);

    await runModelAutoDiscovery();

    expect(syncMock).toHaveBeenCalledTimes(1);
    expect(syncMock.mock.calls[0]?.[0]).toMatchObject({
      providerId: "guest-ok",
      prefix: "guest-ok",
      apiKey: "decrypted-key",
      models: [{ upstreamName: "m", alias: "m" }, { upstreamName: "new-model", alias: "new-model" }],
    });
    expect(removeMock).toHaveBeenCalledWith(["guest-unsafe-proxy"]);
  });
});
