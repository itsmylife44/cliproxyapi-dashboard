import { describe, it, expect, vi, beforeEach } from "vitest";

const findFirstMock = vi.fn();
vi.mock("@/lib/db", () => ({
  prisma: { customProvider: { findFirst: (...args: unknown[]) => findFirstMock(...args) } },
}));

import { effectiveProviderPrefix, hasPrefixConflict } from "@/lib/providers/model-prefix";

describe("effectiveProviderPrefix", () => {
  it("forces the providerId for non-admin owners, ignoring the requested prefix", () => {
    expect(effectiveProviderPrefix({ ownerIsAdmin: false, providerId: "my-gpt", requestedPrefix: "openrouter" })).toBe("my-gpt");
    expect(effectiveProviderPrefix({ ownerIsAdmin: false, providerId: "my-gpt", requestedPrefix: "" })).toBe("my-gpt");
    expect(effectiveProviderPrefix({ ownerIsAdmin: false, providerId: "my-gpt" })).toBe("my-gpt");
  });

  it("keeps the requested prefix for admin owners", () => {
    expect(effectiveProviderPrefix({ ownerIsAdmin: true, providerId: "or", requestedPrefix: " openrouter " })).toBe("openrouter");
  });

  it("returns null for admins without a prefix", () => {
    expect(effectiveProviderPrefix({ ownerIsAdmin: true, providerId: "or", requestedPrefix: "" })).toBeNull();
    expect(effectiveProviderPrefix({ ownerIsAdmin: true, providerId: "or", requestedPrefix: null })).toBeNull();
  });
});

describe("hasPrefixConflict", () => {
  beforeEach(() => findFirstMock.mockReset());

  it("matches another provider's prefix or providerId", async () => {
    findFirstMock.mockResolvedValue({ id: "x" });
    await expect(hasPrefixConflict("openrouter")).resolves.toBe(true);
    expect(findFirstMock).toHaveBeenCalledWith({
      where: { OR: [{ prefix: "openrouter" }, { providerId: "openrouter" }] },
      select: { id: true },
    });
  });

  it("excludes the provider being edited", async () => {
    findFirstMock.mockResolvedValue(null);
    await expect(hasPrefixConflict("my-gpt", "my-gpt")).resolves.toBe(false);
    expect(findFirstMock).toHaveBeenCalledWith({
      where: { OR: [{ prefix: "my-gpt" }, { providerId: "my-gpt" }], NOT: { providerId: "my-gpt" } },
      select: { id: true },
    });
  });
});
