import { describe, it, expect, vi, beforeEach } from "vitest";
import type * as ModelDiscovery from "@/lib/providers/model-discovery";
import type { StoredProvider } from "@/lib/providers/resync";
import type { ProxyProviderConfig } from "@/lib/providers/custom-provider-sync";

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

const applyMock = vi.fn();
const ensurePrefixMock = vi.fn();
vi.mock("@/lib/providers/custom-provider-sync", () => ({
  applyProviderChanges: (...args: unknown[]) => applyMock(...args),
  ensureForceModelPrefix: (...args: unknown[]) => ensurePrefixMock(...args),
}));

vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/security/outbound-url", () => ({
  validateProviderEndpointUrls: vi.fn(async ({ proxyUrl }: { proxyUrl: string | null }) =>
    proxyUrl?.includes("docker-proxy") ? "Proxy URL rejected" : null
  ),
}));

const listMock = vi.fn();
vi.mock("@/lib/providers/model-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelDiscovery>()),
  listProviderModels: (...args: unknown[]) => listMock(...args),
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

function upserted(): ProxyProviderConfig[] {
  return applyMock.mock.calls.flatMap((call) => (call[0] as { upsert: ProxyProviderConfig[] }).upsert);
}

function removed(): string[] {
  return applyMock.mock.calls.flatMap((call) => (call[0] as { remove: string[] }).remove);
}

describe("runModelAutoDiscovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    applyMock.mockResolvedValue({ syncStatus: "ok" });
    ensurePrefixMock.mockResolvedValue(true);
    listMock.mockResolvedValue({ ok: true, modelIds: ["m", "new-model"] });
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

    expect(ensurePrefixMock).toHaveBeenCalled();
    expect(upserted()).toEqual([
      expect.objectContaining({
        providerId: "guest-ok",
        prefix: "guest-ok",
        apiKey: "decrypted-key",
        models: [{ upstreamName: "m", alias: "m" }, { upstreamName: "new-model", alias: "new-model" }],
      }),
    ]);
    expect(removed()).toEqual(["guest-unsafe-proxy"]);
  });

  it("still pushes a provider updated before another provider threw", async () => {
    listMock.mockImplementation(async ({ baseUrl }: { baseUrl: string }) => {
      if (baseUrl.includes("throws")) throw new Error("listing blew up");
      return { ok: true, modelIds: ["m", "new-model"] };
    });
    findManyMock.mockResolvedValue([
      stored("first"),
      stored("throws", { baseUrl: "https://throws.example.com/v1" }),
      stored("last"),
    ]);

    await runModelAutoDiscovery();

    expect(upserted().map((c) => c.providerId)).toEqual(["first", "last"]);
  });
});
