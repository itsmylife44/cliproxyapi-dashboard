import { validateProviderEndpointUrls } from "@/lib/security/outbound-url";
import { hasPrefixConflict } from "@/lib/providers/model-prefix";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("server-only", () => ({}));

vi.mock("@/lib/env", () => ({
  env: { DATABASE_URL: "postgres://", JWT_SECRET: "x", MANAGEMENT_API_KEY: "x" },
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
  AUDIT_ACTION: { CUSTOM_PROVIDER_CREATED: "x" },
  extractIpAddress: vi.fn(() => "127.0.0.1"),
  logAuditAsync: vi.fn(),
}));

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
  pushStoredProviders: vi.fn(async () => [{ providerId: "prov", name: "prov", status: "ok" }]),
}));

vi.mock("@/lib/providers/model-prefix", async () => ({
  ...(await vi.importActual<typeof import("@/lib/providers/model-prefix")>("@/lib/providers/model-prefix")),
  hasPrefixConflict: vi.fn(async () => false),
}));

const adminMock = vi.fn<(userId?: string) => Promise<boolean>>(async () => false);
vi.mock("@/lib/auth/admin", () => ({
  isUserAdmin: (userId: string) => adminMock(userId),
}));

vi.mock("@/lib/security/outbound-url", () => ({
  validateProviderEndpointUrls: vi.fn().mockResolvedValue(null),
}));

const countMock = vi.fn<(arg?: unknown) => Promise<number>>();
const createMock = vi.fn<(arg?: unknown) => unknown>();
const findFirstMock = vi.fn<(arg?: unknown) => unknown>();
const findUniqueMock = vi.fn<(arg?: unknown) => unknown>();
vi.mock("@/lib/db", () => {
  const customProvider = {
    count: (arg?: unknown) => countMock(arg),
    create: (arg?: unknown) => createMock(arg),
    findFirst: (arg?: unknown) => findFirstMock(arg),
    findUnique: (arg?: unknown) => findUniqueMock(arg),
  };
  return {
    prisma: {
      customProvider,
      $transaction: async (run: (tx: unknown) => unknown) => run({ $executeRaw: vi.fn(), customProvider }),
    },
  };
});

const listMock = vi.fn();
vi.mock("@/lib/providers/model-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/providers/model-discovery")>()),
  listProviderModels: (...args: unknown[]) => listMock(...args),
}));

function buildPost(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/custom-providers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

const baseBody = {
  name: "My Provider",
  providerId: "my-provider",
  baseUrl: "https://api.example.com/v1",
  apiKey: "sk-test",
  models: [{ upstreamName: "typed-model", alias: "typed-alias" }],
  excludedModels: [] as string[],
  autoDiscoverModels: true,
};

interface Mapping {
  upstreamName: string;
  alias: string;
}

function createdRow(body: typeof baseBody, models: Mapping[]) {
  return {
    id: "row-1",
    ...body,
    apiKeyHash: "hash",
    apiKeyEncrypted: "enc",
    isActive: true,
    updatedAt: new Date("2026-12-03T00:00:00Z"),
    models,
    excludedModels: (body.excludedModels ?? []).map((pattern: string) => ({ pattern })),
  };
}

describe("POST /api/custom-providers with auto-discovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    countMock.mockResolvedValue(0);
    findFirstMock.mockResolvedValue(null);
    findUniqueMock.mockResolvedValue(null);
    createMock.mockImplementation((arg?: unknown) => {
      const data = (arg as { data: { name: string; models?: { create: Mapping[] } } }).data;
      return createdRow({ ...baseBody, name: data.name }, data.models?.create ?? []);
    });
    vi.mocked(hasPrefixConflict).mockResolvedValue(false);
    vi.mocked(validateProviderEndpointUrls).mockResolvedValue(null);
  });

  it("adds discovered models on top of the mappings typed into the modal", async () => {
    listMock.mockResolvedValue({ ok: true, modelIds: ["typed-model", "upstream-a", "upstream-b"] });

    const { POST } = await import("./route");
    const res = await POST(buildPost(baseBody));

    expect(res.status).toBe(201);
    const arg = createMock.mock.calls[0]?.[0] as { data: { models?: { create: Mapping[] } } };
    expect(arg.data.models?.create).toEqual([
      { upstreamName: "typed-model", alias: "typed-alias" },
      { upstreamName: "upstream-a", alias: "upstream-a" },
      { upstreamName: "upstream-b", alias: "upstream-b" },
    ]);
  });

  it("rejects a non-admin past the per-user auto-discovery cap", async () => {
    countMock.mockResolvedValue(20);

    const { POST } = await import("./route");
    const res = await POST(buildPost(baseBody));

    expect(res.status).toBe(400);
    expect(createMock).not.toHaveBeenCalled();
    expect(listMock).not.toHaveBeenCalled();
  });

  it("excludes matched upstream models but keeps typed mappings in the create", async () => {
    listMock.mockResolvedValue({ ok: true, modelIds: ["upstream-a", "junk-1", "junk-2"] });

    const { POST } = await import("./route");
    const res = await POST(buildPost({ ...baseBody, excludedModels: ["junk-*"] }));

    expect(res.status).toBe(201);
    const arg = createMock.mock.calls[0]?.[0] as { data: { models?: { create: Mapping[] }; excludedModels?: { create: unknown } } };
    expect(arg.data.models?.create.map((m) => m.upstreamName)).toEqual(["typed-model", "upstream-a"]);
    expect(arg.data.excludedModels?.create).toEqual([{ pattern: "junk-*" }]);
  });
});
