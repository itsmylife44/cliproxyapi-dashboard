import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@/lib/auth/admin", () => ({ isUserAdmin: vi.fn(async () => false) }));
vi.mock("@/lib/security/outbound-url", () => ({
  checkOutboundUrl: vi.fn(async (url: string) => ({ ok: true, url: new URL(url) })),
  describeOutboundUrlRejection: vi.fn(),
  getFetchNetworkErrorMessage: vi.fn(() => "unreachable"),
}));

import { listProviderModels, reconcileDiscoveredModels } from "@/lib/providers/model-discovery";
import { excludedModelMatcher, servedModels } from "@/lib/providers/excluded-models";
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

  it("matches whatever string it is given, so callers can apply one matcher to ids and aliases alike", () => {
    const isExcluded = excludedModelMatcher(["gpt-4*"]);
    expect(isExcluded("gpt-4o")).toBe(true);
    expect(isExcluded("my-gpt-4o")).toBe(false);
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

describe("servedModels", () => {
  it("leaves out a mapping whose upstream name or alias matches a pattern", () => {
    const models = [
      { upstreamName: "gpt-4o-2024-08-06", alias: "gpt-4o" },
      { upstreamName: "vendor/embed-3", alias: "embed" },
      { upstreamName: "glm-5", alias: "glm-5" },
    ];
    expect(servedModels(models, ["gpt-4o", "vendor/*"])).toEqual([{ upstreamName: "glm-5", alias: "glm-5" }]);
  });
});

describe("reconcileDiscoveredModels", () => {
  it("adds new listed models except excluded patterns, keeping existing mappings", () => {
    const next = reconcileDiscoveredModels(
      [{ upstreamName: "glm-5", alias: "glm-5" }],
      ["glm-5", "kimi-k2", "GLM-5-preview"],
      ["*-preview"],
    );
    expect(next.models).toEqual([
      { upstreamName: "glm-5", alias: "glm-5" },
      { upstreamName: "kimi-k2", alias: "kimi-k2" },
    ]);
  });

  it("keeps delisted mappings: a short listing never removes models", () => {
    const next = reconcileDiscoveredModels(
      [
        { upstreamName: "old", alias: "old" },
        { upstreamName: "retired", alias: "my-favorite" },
      ],
      ["new"],
      [],
    );
    expect(next.models).toEqual([
      { upstreamName: "old", alias: "old" },
      { upstreamName: "retired", alias: "my-favorite" },
      { upstreamName: "new", alias: "new" },
    ]);
  });

  it("does not add a listed id whose alias a stored mapping already holds", () => {
    const next = reconcileDiscoveredModels(
      [{ upstreamName: "gpt-4o-2024-08-06", alias: "gpt-4o" }],
      ["gpt-4o", "gpt-4o-2024-08-06"],
      [],
    );
    expect(next.models).toEqual([{ upstreamName: "gpt-4o-2024-08-06", alias: "gpt-4o" }]);
  });

  it("never grows past the model limit and reports how many listed models it left out", () => {
    const listed = Array.from({ length: PROVIDER_MODEL_LIMITS.maxModels + 50 }, (_, i) => `m-${i}`);
    const next = reconcileDiscoveredModels([], listed, []);
    expect(next.models).toHaveLength(PROVIDER_MODEL_LIMITS.maxModels);
    expect(next.overflow).toBe(50);
  });
});

describe("listProviderModels", () => {
  function respond(body: string, init: ResponseInit = {}) {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, ...init })));
  }
  const endpoint = { baseUrl: "https://api.example.com/v1", apiKey: "k", headers: { "X-Org": "acme", Authorization: "Bearer spoofed" } };

  it("drops empty, oversized and duplicate ids; the key's Authorization wins over custom headers", async () => {
    respond(JSON.stringify({ data: [{ id: "a" }, { id: "" }, { id: "a" }, { id: "x".repeat(PROVIDER_MODEL_LIMITS.idMaxLength + 1) }, { id: "b" }] }));
    expect(await listProviderModels(endpoint, "user-1")).toEqual({ ok: true, modelIds: ["a", "b"] });
    const init = vi.mocked(fetch).mock.calls[0]?.[1] as RequestInit;
    expect(init.headers).toMatchObject({ "X-Org": "acme", Authorization: "Bearer k" });
  });

  it("makes exactly one request, whatever pagination fields the upstream sends", async () => {
    respond(JSON.stringify({ data: [{ id: "a" }], has_more: true, next_cursor: "c2" }));
    expect(await listProviderModels(endpoint, "user-1")).toEqual({ ok: true, modelIds: ["a"] });
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1);
  });

  it("reports a body larger than the listing size limit as an invalid response", async () => {
    respond(" ".repeat(PROVIDER_MODEL_LIMITS.maxListingBytes + 1));
    expect(await listProviderModels(endpoint, "user-1")).toMatchObject({ ok: false, reason: "invalid_response" });
  });

  it("reports a wrong-shape or non-JSON body as an invalid response", async () => {
    respond(JSON.stringify({ data: "not a list" }));
    expect(await listProviderModels(endpoint, "user-1")).toMatchObject({ ok: false, reason: "invalid_response" });
    respond("<html>");
    expect(await listProviderModels(endpoint, "user-1")).toMatchObject({ ok: false, reason: "invalid_response" });
  });

  it("reports a valid listing with no usable ids as not found", async () => {
    respond(JSON.stringify({ data: [] }));
    expect(await listProviderModels(endpoint, "user-1")).toMatchObject({ ok: false, reason: "not_found" });
  });
});
