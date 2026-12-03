import { validateProviderEndpointUrls } from "@/lib/security/outbound-url";
import { pushStoredProviders } from "@/lib/providers/resync";
import { hasPrefixConflict } from "@/lib/providers/model-prefix";
import { logAuditAsync } from "@/lib/audit";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/security/outbound-url", () => ({
  validateProviderEndpointUrls: vi.fn().mockResolvedValue(null),
}));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/env", () => ({
  env: {
    DATABASE_URL: "postgres://",
    JWT_SECRET: "x",
    MANAGEMENT_API_KEY: "x",
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock("@/lib/auth/session", () => ({
  verifySession: vi.fn(() => ({ userId: "user-1", username: "alice", sessionVersion: 0 })),
}));

vi.mock("@/lib/auth/origin", () => ({ validateOrigin: vi.fn(() => null) }));

vi.mock("@/lib/auth/rate-limit", () => ({
  checkRateLimitWithPreset: vi.fn(() => ({ allowed: true, retryAfterSeconds: 0 })),
}));

vi.mock("@/lib/audit", () => ({
  AUDIT_ACTION: { CUSTOM_PROVIDER_UPDATED: "x", CUSTOM_PROVIDER_DELETED: "y" },
  extractIpAddress: vi.fn(() => "127.0.0.1"),
  logAuditAsync: vi.fn(),
}));

vi.mock("@/lib/cache", () => ({ invalidateProxyModelsCache: vi.fn() }));
vi.mock("@/lib/providers/hash", () => ({ hashProviderKey: vi.fn(() => "hash") }));
vi.mock("@/lib/providers/encrypt", () => ({
  encryptProviderKey: vi.fn(() => "enc"),
  decryptProviderKey: vi.fn(() => "decrypted"),
}));
vi.mock("@/lib/providers/custom-provider-sync", () => ({
  applyProviderChanges: vi.fn(async () => ({ syncStatus: "ok" as const, absent: [] })),
  withProviderListLock: (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/lib/providers/resync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providers/resync")>()),
  pushStoredProviders: vi.fn(async () => [{ providerId: "zai", name: "z.ai", status: "ok" }]),
}));

vi.mock("@/lib/providers/model-prefix", async () => ({
  ...(await vi.importActual<typeof import("@/lib/providers/model-prefix")>("@/lib/providers/model-prefix")),
  hasPrefixConflict: vi.fn(async () => false),
}));

const adminMock = vi.fn<(userId?: string) => Promise<boolean>>(async () => false);
vi.mock("@/lib/auth/admin", () => ({
  isUserAdmin: (userId: string) => adminMock(userId),
}));

const findUniqueMock = vi.fn<(arg?: unknown) => unknown>();
const findFirstMock = vi.fn<(arg?: unknown) => unknown>();
const updateMock = vi.fn<(arg?: unknown) => unknown>();
const deleteMock = vi.fn<(arg?: unknown) => unknown>();
const txUpdate = vi.fn<(arg?: unknown) => unknown>();
const txUpdateMany = vi.fn<(arg?: unknown) => Promise<{ count: number }>>();
const txDeleteMany = vi.fn<(arg?: unknown) => unknown>();
const countMock = vi.fn<(arg?: unknown) => Promise<number>>();
const txExecuteRaw = vi.fn();

vi.mock("@/lib/db", () => ({
  prisma: {
    customProvider: {
      findUnique: (arg?: unknown) => findUniqueMock(arg),
      findFirst: (arg?: unknown) => findFirstMock(arg),
      update: (arg?: unknown) => updateMock(arg),
      delete: (arg?: unknown) => deleteMock(arg),
      count: (arg?: unknown) => countMock(arg),
    },
    providerGroup: { findFirst: vi.fn() },
    $transaction: vi.fn(async (cb: unknown) => {
      const fn = cb as (tx: unknown) => Promise<unknown>;
      return fn({
        $executeRaw: txExecuteRaw,
        customProviderModel: { deleteMany: txDeleteMany },
        customProviderExcludedModel: { deleteMany: txDeleteMany },
        customProvider: { update: txUpdate, updateMany: txUpdateMany, count: (arg?: unknown) => countMock(arg) },
      });
    }),
  },
}));

const listMock = vi.fn();
vi.mock("@/lib/providers/model-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providers/model-discovery")>()),
  listProviderModels: (...args: unknown[]) => listMock(...args),
}));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

function buildPatch(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/custom-providers/p1", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const baseProvider = {
  id: "p1",
  userId: "user-2", // Owned by someone else
  name: "z.ai",
  providerId: "zai",
  baseUrl: "https://api.z.ai",
  prefix: null,
  proxyUrl: null,
  groupId: null,
  headers: {},
  apiKeyHash: "hash",
  apiKeyEncrypted: "enc",
  isShared: true,
  isActive: true,
  autoDiscoverModels: false,
  models: [{ upstreamName: "glm-5", alias: "glm-5" }],
  excludedModels: [],
  updatedAt: new Date("2026-12-03T00:00:00Z"),
};

const loadedAt = baseProvider.updatedAt.toISOString();

describe("PATCH /api/custom-providers/[id] (shared admin gate)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    adminMock.mockResolvedValue(false);
    findUniqueMock.mockResolvedValue(baseProvider);
    txUpdate.mockResolvedValue(baseProvider);
    txUpdateMany.mockResolvedValue({ count: 1 });
    countMock.mockResolvedValue(0);
    vi.mocked(hasPrefixConflict).mockResolvedValue(false);
    vi.mocked(validateProviderEndpointUrls).mockResolvedValue(null);
  });

  /** An edit as the editor sends it: against the row version it loaded. */
  async function callPatch(body: Record<string, unknown>) {
    const { PATCH } = await import("./route");
    const edit = "isActive" in body ? body : { updatedAt: loadedAt, ...body };
    return PATCH(buildPatch(edit), {
      params: Promise.resolve({ id: "p1" }),
    });
  }

  it("rejects non-owner non-admin with 403", async () => {
    const res = await callPatch({ name: "renamed" });
    expect(res.status).toBe(403);
    expect(txUpdate).not.toHaveBeenCalled();
  });

  it("allows admin to edit a shared provider owned by someone else", async () => {
    adminMock.mockResolvedValue(true);
    const res = await callPatch({ name: "renamed-by-admin" });
    expect(res.status).toBe(200);
  });

  it("rejects non-admin attempting to flip isShared", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1", isShared: false });
    const res = await callPatch({ isShared: true });
    expect(res.status).toBe(403);
    expect(txUpdate).not.toHaveBeenCalled();
  });

  it("allows admin to flip isShared", async () => {
    adminMock.mockResolvedValue(true);
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1", isShared: false });
    const res = await callPatch({ isShared: true });
    expect(res.status).toBe(200);
    const updateArg = txUpdate.mock.calls[0]?.[0] as { data: { isShared?: boolean } };
    expect(updateArg.data.isShared).toBe(true);
  });

  it("ignores isShared when value matches existing flag (no admin needed)", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1", isShared: false });
    const res = await callPatch({ isShared: false });
    expect(res.status).toBe(200);
  });

  it("rejects an edit that keeps a stored URL the owner may no longer use", async () => {
    findUniqueMock.mockResolvedValue({
      ...baseProvider,
      userId: "user-1",
      isShared: false,
      baseUrl: "http://10.0.0.5:11434/v1",
      proxyUrl: "socks5://10.0.0.6:1080",
    });
    vi.mocked(validateProviderEndpointUrls).mockImplementation(async ({ baseUrl }) =>
      baseUrl === "http://10.0.0.5:11434/v1" ? { reason: "private_host", message: "Base URL rejected" } : null
    );

    const res = await callPatch({ name: "renamed" });

    expect(res.status).toBe(400);
    expect(validateProviderEndpointUrls).toHaveBeenCalledWith(
      { baseUrl: "http://10.0.0.5:11434/v1", proxyUrl: "socks5://10.0.0.6:1080" },
      false
    );
    expect(txUpdate).not.toHaveBeenCalled();
    expect(pushStoredProviders).not.toHaveBeenCalled();
  });

  it("validates the replacement URL, not the stored one, when the edit changes it", async () => {
    findUniqueMock.mockResolvedValue({
      ...baseProvider,
      userId: "user-1",
      isShared: false,
      baseUrl: "http://10.0.0.5:11434/v1",
    });
    vi.mocked(validateProviderEndpointUrls).mockResolvedValue(null);

    const res = await callPatch({ baseUrl: "https://api.example.com/v1", proxyUrl: "" });

    expect(res.status).toBe(200);
    expect(validateProviderEndpointUrls).toHaveBeenCalledWith(
      { baseUrl: "https://api.example.com/v1", proxyUrl: "" },
      false
    );
  });

  it("turns a provider off by itself and skips the edit checks a status change does not need", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1", prefix: null, baseUrl: "http://10.0.0.5/v1" });
    vi.mocked(hasPrefixConflict).mockResolvedValue(true);
    vi.mocked(validateProviderEndpointUrls).mockResolvedValue({ reason: "private_host", message: "Base URL rejected" });

    const res = await callPatch({ isActive: false });

    expect(res.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith({ where: { id: "p1" }, data: { isActive: false } });
    expect(pushStoredProviders).toHaveBeenCalledWith({ id: "p1" });
    expect(txUpdate).not.toHaveBeenCalled();
  });

  it("reverts the status and reports the unchanged one when CLIProxyAPI does not apply it", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1", isActive: false });
    vi.mocked(pushStoredProviders).mockResolvedValueOnce([{ providerId: "zai", name: "z.ai", status: "failed", reason: "unreachable" }]);

    const res = await callPatch({ isActive: true });

    expect(res.status).toBe(502);
    expect(updateMock.mock.calls.map((call) => (call[0] as { data: unknown }).data)).toEqual([{ isActive: true }, { isActive: false }]);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("stays disabled");
    expect(logAuditAsync).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ isActive: false, syncStatus: "failed" }) })
    );
  });

  it("rejects a status change combined with other fields before writing anything", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1" });

    const res = await callPatch({ isActive: false, name: "renamed" });

    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
    expect(txUpdate).not.toHaveBeenCalled();
  });

  it("rejects exclusions that would leave the provider with no models", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1" });

    const res = await callPatch({ excludedModels: ["glm-*"] });

    expect(res.status).toBe(400);
    expect(txUpdate).not.toHaveBeenCalled();
  });

  it("turning discovery on adds the upstream's new models minus exclusions on name or alias", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1" });
    listMock.mockResolvedValue({ ok: true, modelIds: ["glm-5", "glm-6", "embed-1"] });

    const res = await callPatch({ autoDiscoverModels: true, excludedModels: ["embed-*"] });

    expect(res.status).toBe(200);
    const data = (txUpdate.mock.calls[0]?.[0] as { data: { autoDiscoverModels: boolean; models: { create: unknown } } }).data;
    expect(data.autoDiscoverModels).toBe(true);
    expect(data.models.create).toEqual([
      { upstreamName: "glm-5", alias: "glm-5" },
      { upstreamName: "glm-6", alias: "glm-6" },
    ]);
  });

  it("a failed listing on an otherwise valid edit saves, keeps the mappings and reports the listing error", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1" });
    listMock.mockResolvedValue({ ok: false, reason: "timeout", message: "Request timed out" });

    const res = await callPatch({ autoDiscoverModels: true, excludedModels: [] });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ syncStatus: "ok", listingError: "Request timed out" });
    const updateArg = (txUpdate.mock.calls[0]?.[0] ?? {}) as { data?: { models?: unknown } };
    expect(updateArg.data?.models).toBeUndefined();
  });

  it("does not list the upstream when discovery is already on and every input echoes back unchanged", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1", autoDiscoverModels: true });

    const res = await callPatch({ autoDiscoverModels: true, baseUrl: baseProvider.baseUrl, excludedModels: [], headers: {} });

    expect(res.status).toBe(200);
    expect(listMock).not.toHaveBeenCalled();
  });

  it("refuses an edit made against an older version of the row, so models added meanwhile are not dropped", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1", updatedAt: new Date("2026-12-03T01:00:00Z") });

    const res = await callPatch({ models: [{ upstreamName: "glm-5", alias: "glm-5" }] });

    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("RESOURCE_CHANGED");
    expect(txUpdateMany).not.toHaveBeenCalled();
    expect(txDeleteMany).not.toHaveBeenCalled();
  });

  it("writes nothing when the row changed between the read and the write", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1" });
    listMock.mockResolvedValue({ ok: true, modelIds: ["glm-5", "glm-6"] });
    txUpdateMany.mockResolvedValue({ count: 0 });

    const res = await callPatch({ autoDiscoverModels: true, excludedModels: [] });

    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("RESOURCE_CHANGED");
    expect(txUpdateMany).toHaveBeenCalledWith({ where: { id: "p1", updatedAt: baseProvider.updatedAt }, data: { updatedAt: expect.any(Date) } });
    expect(txUpdate).not.toHaveBeenCalled();
    expect(txDeleteMany).not.toHaveBeenCalled();
  });

  it("counts turning discovery on against the owner's cap before listing anything", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1" });
    countMock.mockResolvedValue(20);

    const res = await callPatch({ autoDiscoverModels: true });

    expect(res.status).toBe(400);
    expect(countMock).toHaveBeenCalledWith({ where: { userId: "user-1", autoDiscoverModels: true } });
    expect(listMock).not.toHaveBeenCalled();
    expect(txUpdate).not.toHaveBeenCalled();
  });

  it("re-checks the cap under the owner's lock inside the write, where parallel requests serialize", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1" });
    listMock.mockResolvedValue({ ok: true, modelIds: ["glm-5"] });
    // A parallel request took the last slot after this one's pre-check passed.
    countMock.mockResolvedValueOnce(19).mockResolvedValueOnce(20);

    const res = await callPatch({ autoDiscoverModels: true });

    expect(res.status).toBe(400);
    expect(txExecuteRaw).toHaveBeenCalledTimes(1);
    expect(txUpdate).not.toHaveBeenCalled();
  });

  it("does not rate-limit status changes", async () => {
    const { checkRateLimitWithPreset } = await import("@/lib/auth/rate-limit");
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1" });

    await callPatch({ isActive: false });

    expect(checkRateLimitWithPreset).not.toHaveBeenCalled();
  });

  it("accepts an edit without updatedAt from an API caller, checked against the row it read", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1" });
    const { PATCH } = await import("./route");

    const res = await PATCH(buildPatch({ name: "renamed" }), { params: Promise.resolve({ id: "p1" }) });

    expect(res.status).toBe(200);
    expect(txUpdateMany).toHaveBeenCalledWith({ where: { id: "p1", updatedAt: baseProvider.updatedAt }, data: { updatedAt: expect.any(Date) } });
  });

  it("accepts an empty mapping list while discovery is on and stored models remain served", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1", autoDiscoverModels: true });
    listMock.mockResolvedValue({ ok: true, modelIds: ["glm-6"] });

    const res = await callPatch({ models: [], excludedModels: ["glm-5"] });

    expect(res.status).toBe(200);
    const data = (txUpdate.mock.calls[0]?.[0] as { data: { models: { create: unknown } } }).data;
    expect(data.models.create).toEqual([{ upstreamName: "glm-6", alias: "glm-6" }]);
  });

  it("rejects an empty mapping list when discovery is off", async () => {
    findUniqueMock.mockResolvedValue({ ...baseProvider, userId: "user-1" });

    const res = await callPatch({ models: [] });

    expect(res.status).toBe(400);
    expect(txUpdate).not.toHaveBeenCalled();
  });
});
