import { describe, it, expect, vi, beforeEach } from "vitest";

const lookupMock = vi.fn();
vi.mock("dns/promises", () => ({ lookup: (...args: unknown[]) => lookupMock(...args) }));

import {
  checkOutboundUrl,
  validateProviderEndpointUrls,
  PROVIDER_PROXY_URL_SCHEMES,
} from "@/lib/security/outbound-url";

describe("checkOutboundUrl", () => {
  beforeEach(() => {
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  });

  it("accepts a public https URL", async () => {
    const result = await checkOutboundUrl("https://api.example.com/v1", { allowLocal: false });
    expect(result.ok).toBe(true);
  });

  it.each([
    "docker://docker-proxy:2375",
    "unix:///var/run/docker.sock",
    "file:///etc/passwd",
    "tcp://docker-proxy:2375",
    "gopher://example.com/",
  ])("rejects non-http scheme %s", async (url) => {
    const result = await checkOutboundUrl(url, { allowLocal: true });
    expect(result).toMatchObject({ ok: false, reason: "invalid_scheme" });
  });

  it.each([
    "http://docker-proxy:2375/containers/create",
    "http://cliproxyapi-docker-proxy:2375",
    "http://postgres:5432",
  ])("always blocks internal service %s, even with allowLocal", async (url) => {
    const result = await checkOutboundUrl(url, { allowLocal: true });
    expect(result).toMatchObject({ ok: false, reason: "private_host" });
  });

  it.each([
    "http://127.0.0.1:2375",
    "http://localhost:2375",
    "http://172.18.0.5:2375",
    "http://10.0.0.1",
    "http://[::1]:2375",
    "http://2130706433/",
    "http://0x7f.1/",
  ])("blocks private address %s when allowLocal is off", async (url) => {
    const result = await checkOutboundUrl(url, { allowLocal: false });
    expect(result).toMatchObject({ ok: false, reason: "private_host" });
  });

  it("blocks cloud metadata even with allowLocal", async () => {
    const result = await checkOutboundUrl("http://169.254.169.254/latest", { allowLocal: true });
    expect(result).toMatchObject({ ok: false, reason: "private_host" });
  });

  it("blocks hostnames that resolve to a private IP", async () => {
    lookupMock.mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "172.18.0.5", family: 4 },
    ]);
    const result = await checkOutboundUrl("http://rebind.example.com", { allowLocal: false });
    expect(result).toMatchObject({ ok: false, reason: "private_host", resolvedIp: "172.18.0.5" });
  });

  it("fails closed when DNS resolution fails", async () => {
    lookupMock.mockRejectedValue(new Error("ENOTFOUND"));
    const result = await checkOutboundUrl("http://nope.invalid", { allowLocal: false });
    expect(result).toMatchObject({ ok: false, reason: "dns_failed" });
  });

  it("allows socks5 only when proxy schemes are requested", async () => {
    const asBase = await checkOutboundUrl("socks5://proxy.example.com:1080", { allowLocal: false });
    expect(asBase).toMatchObject({ ok: false, reason: "invalid_scheme" });
    const asProxy = await checkOutboundUrl("socks5://proxy.example.com:1080", {
      allowLocal: false,
      allowedSchemes: PROVIDER_PROXY_URL_SCHEMES,
    });
    expect(asProxy.ok).toBe(true);
  });
});

describe("validateProviderEndpointUrls", () => {
  beforeEach(() => {
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  });

  it("returns null for safe URLs and empty proxy", async () => {
    await expect(
      validateProviderEndpointUrls({ baseUrl: "https://api.example.com/v1", proxyUrl: "" }, false)
    ).resolves.toBeNull();
  });

  it("rejects a base URL pointing at docker-proxy", async () => {
    await expect(
      validateProviderEndpointUrls({ baseUrl: "http://docker-proxy:2375/containers/create?x=" }, true)
    ).resolves.toMatch(/^Base URL rejected/);
  });

  it("rejects a proxy URL pointing at a private host", async () => {
    await expect(
      validateProviderEndpointUrls(
        { baseUrl: "https://api.example.com/v1", proxyUrl: "http://172.18.0.5:2375" },
        false
      )
    ).resolves.toMatch(/^Proxy URL rejected/);
  });
});
