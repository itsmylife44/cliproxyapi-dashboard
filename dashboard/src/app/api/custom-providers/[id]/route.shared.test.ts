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
const txDeleteMany = vi.fn<(arg?: unknown) => unknown>();

vi.mock("@/lib/db", () => ({
  prisma: {
    customProvider: {
      findUnique: (arg?: unknown) => findUniqueMock(arg),
      findFirst: (arg?: unknown) => findFirstMock(arg),
      update: (arg?: unknown) => updateMock(arg),
      delete: (arg?: unknown) => deleteMock(arg),
    },
    providerGroup: { findFirst: vi.fn() },
    $transaction: vi.fn(async (cb: unknown) => {
      const fn = cb as (tx: unknown) => Promise<unknown>;
      return fn({
        customProviderModel: { deleteMany: txDeleteMany },
        customProviderExcludedModel: { deleteMany: txDeleteMany },
        customProvider: { update: txUpdate },
      });
    }),
  },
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
  models: [{ upstreamName: "glm-5", alias: "glm-5" }],
  excludedModels: [],
};

describe("PATCH /api/custom-providers/[id] (shared admin gate)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    adminMock.mockResolvedValue(false);
    findUniqueMock.mockResolvedValue(baseProvider);
    txUpdate.mockResolvedValue(baseProvider);
  });

  async function callPatch(body: unknown) {
    const { PATCH } = await import("./route");
    return PATCH(buildPatch(body), {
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
      baseUrl === "http://10.0.0.5:11434/v1" ? "Base URL rejected" : null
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
    vi.mocked(validateProviderEndpointUrls).mockResolvedValue("Base URL rejected");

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
});
