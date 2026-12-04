import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { PATCH } from "./route";

// Runs the real resync and custom-provider-sync against a fake CLIProxyAPI; only the database, the
// session and the URL policy are stubbed.
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", () => ({ env: { MANAGEMENT_API_KEY: "mgmt" } }));
vi.mock("@/lib/cache", () => ({ invalidateProxyModelsCache: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/auth/session", () => ({ verifySession: vi.fn(async () => ({ userId: "user-1" })) }));
vi.mock("@/lib/auth/origin", () => ({ validateOrigin: () => null }));
vi.mock("@/lib/auth/admin", () => ({ isUserAdmin: vi.fn(async () => false) }));
vi.mock("@/lib/audit", () => ({ AUDIT_ACTION: {}, extractIpAddress: () => "127.0.0.1", logAuditAsync: vi.fn() }));
vi.mock("@/lib/providers/encrypt", () => ({ encryptProviderKey: vi.fn(), decryptProviderKey: vi.fn(() => "key") }));
vi.mock("@/lib/security/outbound-url", () => ({
  validateProviderEndpointUrls: vi.fn(async ({ baseUrl }: { baseUrl: string }) =>
    baseUrl.includes("docker-proxy") ? { reason: "private_host", message: "Base URL rejected" } : null
  ),
}));

let row: Record<string, unknown>;
vi.mock("@/lib/db", () => ({
  prisma: {
    customProvider: {
      findUnique: vi.fn(async () => row),
      findMany: vi.fn(async () => [row]),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => (row = { ...row, ...data })),
    },
  },
}));

type Entry = Record<string, unknown>;

function fakeProxy(initial: Entry[], failReadsAfterPut = 0) {
  let list = initial;
  let failingReads = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/force-model-prefix")) return new Response(null, { status: 200 });
    if (init?.method === "PUT") {
      list = JSON.parse(String(init.body)) as Entry[];
      failingReads = failReadsAfterPut;
      return new Response("{}", { status: 200 });
    }
    if (failingReads-- > 0) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ "openai-compatibility": list }), { status: 200 });
  }));
  return () => list;
}

async function setActive(isActive: boolean) {
  return PATCH(
    new NextRequest("http://localhost/api/custom-providers/p1", { method: "PATCH", body: JSON.stringify({ isActive }) }),
    { params: Promise.resolve({ id: "p1" }) }
  );
}

beforeEach(() => {
  row = {
    id: "p1",
    providerId: "zai",
    name: "z.ai",
    userId: "user-1",
    baseUrl: "https://api.z.ai/v1",
    proxyUrl: null,
    prefix: "zai",
    headers: {},
    apiKeyHash: "hash",
    apiKeyEncrypted: "enc",
    isActive: false,
    isShared: false,
    models: [{ upstreamName: "glm", alias: "glm" }],
    excludedModels: [],
  };
});

describe("PATCH /api/custom-providers/[id] status change", () => {
  it("refuses to enable a provider whose URL the owner may not use, reverting the row and evicting the entry", async () => {
    row.baseUrl = "http://docker-proxy:2375/v1";
    const list = fakeProxy([{ name: "zai", "base-url": "http://docker-proxy:2375/v1", disabled: true, "api-key-entries": [] }]);

    const res = await setActive(true);

    expect(res.status).toBe(502);
    expect(row.isActive).toBe(false);
    expect(list()).toEqual([]);
  });

  it("keeps a change CLIProxyAPI applied but could not confirm, and says so", async () => {
    const list = fakeProxy([], 2);

    const res = await setActive(true);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ syncStatus: "unverified" });
    expect(row.isActive).toBe(true);
    expect(list()).toEqual([expect.objectContaining({ name: "zai", disabled: false })]);
  });

  it("disables an active provider whose URL the owner may no longer use", async () => {
    row.isActive = true;
    row.baseUrl = "http://docker-proxy:2375/v1";
    const list = fakeProxy([{ name: "zai", "base-url": "http://docker-proxy:2375/v1", disabled: false, "api-key-entries": [] }]);

    const res = await setActive(false);

    expect(res.status).toBe(200);
    expect(row.isActive).toBe(false);
    expect(list()).toEqual([]);
  });

  it("pushes again when asked to disable a provider CLIProxyAPI still has enabled", async () => {
    const list = fakeProxy([{ name: "zai", "base-url": "https://api.z.ai/v1", disabled: false, "api-key-entries": [{ "api-key": "key" }] }]);

    const res = await setActive(false);

    expect(res.status).toBe(200);
    expect(row.isActive).toBe(false);
    expect(list()).toEqual([expect.objectContaining({ name: "zai", disabled: true })]);
  });

  it("reverts enabling an unsafe provider even when the eviction could not be read back", async () => {
    row.baseUrl = "http://docker-proxy:2375/v1";
    fakeProxy([{ name: "zai", "base-url": "http://docker-proxy:2375/v1", disabled: true, "api-key-entries": [] }], 2);

    const res = await setActive(true);

    expect(res.status).toBe(502);
    expect(row.isActive).toBe(false);
  });

  it("turns off a provider whose exclusions match every model", async () => {
    row.isActive = true;
    row.excludedModels = [{ pattern: "*" }];
    const list = fakeProxy([{ name: "zai", "base-url": "https://api.z.ai/v1", disabled: false, "api-key-entries": [{ "api-key": "key" }] }]);

    const res = await setActive(false);

    expect(res.status).toBe(200);
    expect(row.isActive).toBe(false);
    expect(list()).toEqual([expect.objectContaining({ name: "zai", disabled: true, "api-key-entries": [{ "api-key": "key" }] })]);
  });
});
