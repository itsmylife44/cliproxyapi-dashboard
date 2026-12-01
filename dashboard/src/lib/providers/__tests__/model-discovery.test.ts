import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));
vi.mock("@/lib/security/provider-url-policy", () => ({ getProviderUrlPolicy: vi.fn() }));

const { reconcileDiscoveredModels } = await import("@/lib/providers/model-discovery");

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
});
