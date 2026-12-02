import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@/lib/auth/admin", () => ({ isUserAdmin: vi.fn(async () => false) }));
vi.mock("@/lib/security/outbound-url", () => ({
  checkOutboundUrl: vi.fn(async (url: string) => ({ ok: true, url: new URL(url) })),
  describeOutboundUrlRejection: vi.fn(),
  getFetchNetworkErrorMessage: vi.fn(() => "unreachable"),
}));

import { excludedModelMatcher, listProviderModels, reconcileDiscoveredModels } from "@/lib/providers/model-discovery";
import { PROVIDER_MODEL_LIMITS } from "@/lib/validation/schemas";

describe("excludedModelMatcher", () => {
  it("matches CLIProxyAPI wildcard semantics case-insensitively", () => {
    const isExcluded = excludedModelMatcher(["*-preview", "gpt-4*", "exact", "a*b*c"]);
    expect(isExcluded("GLM-5-Preview")).toBe(true);
    expect(isExcluded("gpt-4o-mini")).toBe(true);
    expect(isExcluded("exact")).toBe(true);
    expect(isExcluded("exactly")).toBe(false);
    expect(isExcluded("axxbyyc")).toBe(true);
    expect(isExcluded("acb")).toBe(false);
    expect(isExcluded("glm-5")).toBe(false);
  });

  it("does not let a trailing segment reuse characters a middle segment consumed", () => {
    expect(excludedModelMatcher(["*ab*b"])("ab")).toBe(false);
    expect(excludedModelMatcher(["*ab*b"])("abb")).toBe(true);
  });

  it("stays fast on patterns that make a backtracking regex exponential", () => {
    const isExcluded = excludedModelMatcher(["*a*a*a*a*a*a*a*b"]);
    const id = "a".repeat(PROVIDER_MODEL_LIMITS.idMaxLength);
    const started = performance.now();
    for (let i = 0; i < 1000; i++) isExcluded(id);
    expect(performance.now() - started).toBeLessThan(500);
    expect(isExcluded(id)).toBe(false);
  });
});

describe("reconcileDiscoveredModels", () => {
  it("adds new listed models except excluded patterns, keeping existing mappings", () => {
    const next = reconcileDiscoveredModels(
      [{ upstreamName: "glm-5", alias: "glm-5" }],
      ["glm-5", "kimi-k2", "GLM-5-preview"],
      ["*-preview"],
    );
    expect(next).toEqual([
      { upstreamName: "glm-5", alias: "glm-5" },
      { upstreamName: "kimi-k2", alias: "kimi-k2" },
    ]);
  });

  it("drops delisted identity mappings but keeps user-defined aliases", () => {
    const next = reconcileDiscoveredModels(
      [
        { upstreamName: "old", alias: "old" },
        { upstreamName: "retired", alias: "my-favorite" },
      ],
      ["new"],
      [],
    );
    expect(next).toEqual([
      { upstreamName: "retired", alias: "my-favorite" },
      { upstreamName: "new", alias: "new" },
    ]);
  });

  it("never grows past the model limit", () => {
    const listed = Array.from({ length: PROVIDER_MODEL_LIMITS.maxModels + 50 }, (_, i) => `m-${i}`);
    expect(reconcileDiscoveredModels([], listed, [])).toHaveLength(PROVIDER_MODEL_LIMITS.maxModels);
  });
});

describe("listProviderModels", () => {
  function respond(body: string, init: ResponseInit = {}) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, ...init })));
  }
  const endpoint = { baseUrl: "https://api.example.com/v1", apiKey: "k", headers: { "X-Org": "acme" } };

  it("drops empty, oversized and duplicate ids and sends the provider's headers", async () => {
    respond(JSON.stringify({ data: [{ id: "a" }, { id: "" }, { id: "a" }, { id: "x".repeat(PROVIDER_MODEL_LIMITS.idMaxLength + 1) }, { id: "b" }] }));
    expect(await listProviderModels(endpoint, "user-1")).toEqual({ ok: true, modelIds: ["a", "b"] });
    const init = vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit;
    expect(init.headers).toMatchObject({ "X-Org": "acme", Authorization: "Bearer k" });
  });

  it("rejects a listing above the model limit instead of truncating it silently", async () => {
    const data = Array.from({ length: PROVIDER_MODEL_LIMITS.maxModels + 1 }, (_, i) => ({ id: `m-${i}` }));
    respond(JSON.stringify({ data }));
    expect(await listProviderModels(endpoint, "user-1")).toMatchObject({ ok: false, reason: "invalid_response" });
  });

  it("stops reading a body larger than the listing size limit", async () => {
    respond(" ".repeat(PROVIDER_MODEL_LIMITS.maxListingBytes + 1));
    expect(await listProviderModels(endpoint, "user-1")).toMatchObject({ ok: false, reason: "invalid_response" });
  });
});
