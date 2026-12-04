import { describe, it, expect, vi, beforeEach } from "vitest";
import type * as ModelDiscovery from "@/lib/providers/model-discovery";
import type { StoredProvider } from "@/lib/providers/resync";
import { PROVIDER_MODEL_LIMITS } from "@/lib/validation/schemas";

const loggerMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", () => ({ env: { DATABASE_URL: "postgres://", JWT_SECRET: "x", MANAGEMENT_API_KEY: "x", LOG_LEVEL: "silent", NODE_ENV: "test" } }));

const findManyMock = vi.hoisted(() => vi.fn());
const txUpdateMany = vi.hoisted(() => vi.fn());
const txCreateMany = vi.hoisted(() => vi.fn());
const tx = {
  customProviderModel: { createMany: txCreateMany },
  customProvider: { updateMany: txUpdateMany },
};
vi.mock("@/lib/db", () => ({
  prisma: {
    customProvider: { findMany: (...args: unknown[]) => findManyMock(...args) },
    $transaction: (run: (client: typeof tx) => unknown) => run(tx),
  },
}));

const pushMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/providers/resync", () => ({
  STORED_PROVIDER_INCLUDE: {},
  pushStoredProviders: (...args: unknown[]) => pushMock(...args),
  resolveStoredProviderKey: (p: StoredProvider) =>
    p.apiKeyEncrypted ? { ok: true, apiKey: "decrypted-key" } : { ok: false, status: "skipped", reason: "no_encrypted_key" },
}));

vi.mock("@/lib/logger", () => ({ logger: loggerMock }));

const listMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/providers/model-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof ModelDiscovery>()),
  listProviderModels: (...args: unknown[]) => listMock(...args),
}));

const NOW = new Date("2026-12-03T00:00:00Z");

function stored(providerId: string, overrides: Partial<StoredProvider> = {}): StoredProvider {
  return ({
    id: `row-${providerId}`,
    providerId,
    userId: "guest-1",
    baseUrl: `https://${providerId}.example.com/v1`,
    headers: null,
    apiKeyEncrypted: "enc",
    autoDiscoverModels: true,
    isActive: true,
    updatedAt: NOW,
    models: [{ upstreamName: "m", alias: "m" }],
    excludedModels: [],
    ...overrides,
  }) as StoredProvider;
}

/** Models added per provider row, as written. */
type CreatedModels = { data: Array<{ customProviderId: string; upstreamName: string; alias: string }> };

function added(): Record<string, unknown> {
  return Object.fromEntries(
    txCreateMany.mock.calls.map((call) => {
      const { data } = call[0] as CreatedModels;
      return [data[0]?.customProviderId, data.map(({ upstreamName, alias }) => ({ upstreamName, alias }))];
    })
  );
}

/** A fresh module per test: the pass remembers where it stopped. */
async function loadPass() {
  vi.resetModules();
  return (await import("@/lib/providers/model-auto-discovery")).runModelAutoDiscovery;
}

beforeEach(() => {
  vi.clearAllMocks();
  pushMock.mockResolvedValue([]);
  txUpdateMany.mockResolvedValue({ count: 1 });
  listMock.mockResolvedValue({ ok: true, modelIds: ["m", "new-model", "skip-me"] });
});

describe("runModelAutoDiscovery", () => {
  it("adds newly listed models minus exclusions and pushes the opted-in set", async () => {
    findManyMock.mockResolvedValue([stored("first", { excludedModels: [{ pattern: "skip-*" }] } as Partial<StoredProvider>)]);

    await (await loadPass())();

    expect(added()).toEqual({ "row-first": [{ upstreamName: "new-model", alias: "new-model" }] });
    expect(pushMock).toHaveBeenCalledWith({ autoDiscoverModels: true, isActive: true }, new Map(), { keepUnresolved: true });
  });

  it("keeps mappings when the upstream listing fails but still pushes, retrying an earlier failed push", async () => {
    listMock.mockResolvedValue({ ok: false, reason: "upstream", message: "HTTP 500" });
    findManyMock.mockResolvedValue([stored("down")]);

    await (await loadPass())();

    expect(txUpdateMany).not.toHaveBeenCalled();
    expect(pushMock).toHaveBeenCalledTimes(1);
  });

  it("claims the row on the version it listed from, and writes nothing when that version is gone", async () => {
    findManyMock.mockResolvedValue([stored("edited")]);
    txUpdateMany.mockResolvedValue({ count: 0 });

    await (await loadPass())();

    expect(txUpdateMany).toHaveBeenCalledWith({
      where: { id: "row-edited", updatedAt: NOW, autoDiscoverModels: true, isActive: true },
      data: { updatedAt: expect.any(Date) },
    });
    expect(txCreateMany).not.toHaveBeenCalled();
  });

  it("logs a warning and skips a row whose key cannot be recovered", async () => {
    findManyMock.mockResolvedValue([stored("legacy", { apiKeyEncrypted: null })]);

    await (await loadPass())();

    expect(listMock).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "legacy", reason: "no_encrypted_key" }),
      expect.stringContaining("unrecoverable key")
    );
  });

  it("keeps going past a failing provider", async () => {
    listMock.mockImplementation(async ({ baseUrl }: { baseUrl: string }) => {
      if (baseUrl.includes("throws")) throw new Error("listing blew up");
      return { ok: true, modelIds: ["m", "new-model"] };
    });
    findManyMock.mockResolvedValue([stored("first"), stored("throws"), stored("last")]);

    await (await loadPass())();

    expect(Object.keys(added()).sort()).toEqual(["row-first", "row-last"]);
  });

  it("logs when the model limit leaves listed models out", async () => {
    const full = Array.from({ length: PROVIDER_MODEL_LIMITS.maxModels }, (_, i) => ({ upstreamName: `m-${i}`, alias: `m-${i}` }));
    findManyMock.mockResolvedValue([stored("full", { models: full } as Partial<StoredProvider>)]);
    listMock.mockResolvedValue({ ok: true, modelIds: ["extra-1", "extra-2"] });

    await (await loadPass())();

    expect(txCreateMany).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.objectContaining({ providerId: "full", overflow: 2 }), expect.stringContaining("model limit"));
  });

  it("lists at most four upstreams at a time", async () => {
    const pending: Array<() => void> = [];
    let inFlight = 0;
    let peak = 0;
    listMock.mockImplementation(async () => {
      peak = Math.max(peak, ++inFlight);
      const gate = Promise.withResolvers<void>();
      pending.push(gate.resolve);
      await gate.promise;
      inFlight--;
      return { ok: false, reason: "upstream", message: "x" };
    });
    findManyMock.mockResolvedValue(Array.from({ length: 10 }, (_, i) => stored(`p${i}`)));

    const pass = (await loadPass())();
    // Release listings one at a time until the pass has started all of them.
    while (listMock.mock.calls.length < 10 || pending.length > 0) {
      await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
      pending.shift()!();
    }
    await pass;

    expect(listMock).toHaveBeenCalledTimes(10);
    expect(peak).toBe(4);
  });

  it("reaches every provider across passes, whatever order the database returns them in", async () => {
    // A locale collation that ignores hyphens returns these in a different order than JS compares them.
    const ids = ["ab-c", "a-bd", "abe", "a-bz"];
    findManyMock.mockImplementation(async () => ids.map((id) => stored(id)));
    const listed: string[] = [];
    let budgetSpent = false;
    listMock.mockImplementation(async ({ baseUrl }: { baseUrl: string }) => {
      listed.push(new URL(baseUrl).hostname.split(".")[0]!);
      budgetSpent = true; // the budget runs out after one provider per pass
      return { ok: false, reason: "upstream", message: "x" };
    });
    const realNow = Date.now;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => (budgetSpent ? realNow() + 2 * 60_000 : realNow()));
    const run = await loadPass();

    try {
      for (let pass = 0; pass < ids.length; pass++) {
        budgetSpent = false;
        await run();
      }
    } finally {
      nowSpy.mockRestore();
    }

    expect(new Set(listed)).toEqual(new Set(ids));
    expect(loggerMock.warn).toHaveBeenCalledWith(expect.objectContaining({ deferred: expect.any(Array) }), expect.stringContaining("deferred"));
  });
});
