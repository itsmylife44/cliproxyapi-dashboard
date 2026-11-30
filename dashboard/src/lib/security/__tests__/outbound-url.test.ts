import { describe, it, expect, vi, beforeEach } from "vitest";

const lookupMock = vi.fn();
vi.mock("dns/promises", () => ({ lookup: (...args: unknown[]) => lookupMock(...args) }));

import {
  checkOutboundUrl,
  validateProviderEndpointUrls,
  PROVIDER_PROXY_URL_SCHEMES,
  providerUrlPolicyFor,
  type ProviderUrlPolicy,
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

const STRICT: ProviderUrlPolicy = { allowLocal: false, allowedLocalHosts: [] };
const ADMIN_LOCAL: ProviderUrlPolicy = { allowLocal: true, allowedLocalHosts: [] };

describe("validateProviderEndpointUrls", () => {
  beforeEach(() => {
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  });

  it("returns null for safe URLs and empty proxy", async () => {
    await expect(
      validateProviderEndpointUrls({ baseUrl: "https://api.example.com/v1", proxyUrl: "" }, STRICT)
    ).resolves.toBeNull();
  });

  it("rejects a base URL pointing at docker-proxy, even for admins with local access", async () => {
    await expect(
      validateProviderEndpointUrls({ baseUrl: "http://docker-proxy:2375/containers/create" }, ADMIN_LOCAL)
    ).resolves.toMatch(/^Base URL rejected/);
  });

  it("rejects a proxy URL pointing at a private host", async () => {
    await expect(
      validateProviderEndpointUrls(
        { baseUrl: "https://api.example.com/v1", proxyUrl: "http://172.18.0.5:2375" },
        STRICT
      )
    ).resolves.toMatch(/^Proxy URL rejected/);
  });

  it.each([
    "https://api.example.com/v1?",
    "https://api.example.com/containers/create?name=x&",
    "https://api.example.com/v1#frag",
  ])("rejects base URL with query or fragment: %s", async (baseUrl) => {
    await expect(validateProviderEndpointUrls({ baseUrl }, ADMIN_LOCAL)).resolves.toBe(
      "Base URL rejected: URL must not contain a query string or fragment"
    );
  });

  it("lets a non-admin use only allowlisted local hosts", async () => {
    const policy: ProviderUrlPolicy = { allowLocal: false, allowedLocalHosts: ["host.docker.internal:11434"] };
    lookupMock.mockResolvedValue([{ address: "192.168.65.254", family: 4 }]);
    await expect(
      validateProviderEndpointUrls({ baseUrl: "http://host.docker.internal:11434/v1" }, policy)
    ).resolves.toBeNull();
    await expect(
      validateProviderEndpointUrls({ baseUrl: "http://host.docker.internal:8080/v1" }, policy)
    ).resolves.toMatch(/^Base URL rejected/);
    await expect(
      validateProviderEndpointUrls({ baseUrl: "http://192.168.1.10:11434/v1" }, policy)
    ).resolves.toMatch(/^Base URL rejected/);
  });

  it("never allowlists cloud metadata or infrastructure hosts", async () => {
    const policy: ProviderUrlPolicy = {
      allowLocal: false,
      allowedLocalHosts: ["169.254.169.254", "docker-proxy:2375"],
    };
    await expect(
      validateProviderEndpointUrls({ baseUrl: "http://169.254.169.254/latest" }, policy)
    ).resolves.toMatch(/^Base URL rejected/);
    await expect(
      validateProviderEndpointUrls({ baseUrl: "http://docker-proxy:2375/v1" }, policy)
    ).resolves.toMatch(/^Base URL rejected/);
  });
});

describe("providerUrlPolicyFor", () => {
  const config = { allowLocalProviderUrls: true, allowedLocalProviderHosts: ["ollama:11434"] };

  it("gives admins blanket local access when the flag is on", () => {
    expect(providerUrlPolicyFor(true, config)).toEqual({ allowLocal: true, allowedLocalHosts: ["ollama:11434"] });
  });

  it("limits non-admins to the allowlist even when the flag is on", () => {
    expect(providerUrlPolicyFor(false, config)).toEqual({ allowLocal: false, allowedLocalHosts: ["ollama:11434"] });
  });

  it("denies local access to admins when the flag is off", () => {
    expect(providerUrlPolicyFor(true, { ...config, allowLocalProviderUrls: false }).allowLocal).toBe(false);
  });
});
