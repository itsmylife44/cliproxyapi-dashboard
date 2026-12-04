import { describe, it, expect, vi, beforeEach } from "vitest";

const lookupMock = vi.fn();
vi.mock("dns/promises", () => ({ lookup: (...args: unknown[]) => lookupMock(...args) }));

import {
  checkOutboundUrl,
  validateProviderEndpointUrls,
  PROVIDER_PROXY_URL_SCHEMES,
} from "@/lib/security/outbound-url";

const USER = { allowPrivate: false };
const ADMIN = { allowPrivate: true };

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});

describe("checkOutboundUrl", () => {
  it.each(["https://api.example.com/v1", "https://www.fdic.gov/v1", "https://fd.io/v1"])(
    "accepts public URL %s",
    async (url) => {
      expect((await checkOutboundUrl(url, USER)).ok).toBe(true);
    }
  );

  it.each([
    "docker://docker-proxy:2375",
    "unix:///var/run/docker.sock",
    "file:///etc/passwd",
    "tcp://docker-proxy:2375",
    "gopher://example.com/",
  ])("rejects non-http scheme %s", async (url) => {
    expect(await checkOutboundUrl(url, ADMIN)).toMatchObject({ ok: false, reason: "invalid_scheme" });
  });

  it.each([
    "http://docker-proxy:2375/containers/create",
    "http://cliproxyapi-docker-proxy:2375",
    "http://postgres:5432",
    "http://postgres.:5432",
    "http://docker-proxy.:2375",
    "http://169.254.169.254/latest",
    "http://169.254.170.2/v2/credentials",
    "http://192.0.0.192/opc/v2",
    "http://100.100.100.200/latest",
    "http://[fd00:ec2::254]/latest",
    "http://[fd00:ec2:0:0:0:0:0:254]/latest",
  ])("blocks infrastructure and cloud metadata %s, even for admins", async (url) => {
    expect(await checkOutboundUrl(url, ADMIN)).toMatchObject({ ok: false, reason: "private_host" });
  });

  it.each([
    "http://127.0.0.1:2375",
    "http://localhost:2375",
    "http://172.18.0.5:2375",
    "http://10.0.0.1",
    "http://100.64.0.1",
    "http://[::1]:2375",
    "http://[::ffff:127.0.0.1]/",
    "http://[fd12::1]/",
    "http://2130706433/",
    "http://0x7f.1/",
    "http://[2002:7f00:1::]/",
    "http://[64:ff9b:1::7f00:1]/",
    "http://[::7f00:1]/",
  ])("blocks private address %s for non-admins", async (url) => {
    lookupMock.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    expect(await checkOutboundUrl(url, USER)).toMatchObject({ ok: false, reason: "private_host" });
  });

  it.each(["http://127.0.0.1:11434/v1", "http://192.168.1.10:1234/v1", "http://[::1]:11434/v1"])(
    "lets admins reach local endpoint %s",
    async (url) => {
      expect((await checkOutboundUrl(url, ADMIN)).ok).toBe(true);
    }
  );

  it("blocks hostnames where any resolved address is private", async () => {
    lookupMock.mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "172.18.0.5", family: 4 },
    ]);
    expect(await checkOutboundUrl("http://rebind.example.com", USER)).toMatchObject({
      ok: false,
      reason: "private_host",
      resolvedIp: "172.18.0.5",
    });
  });

  it("fails closed when DNS resolution fails", async () => {
    lookupMock.mockRejectedValue(new Error("ENOTFOUND"));
    expect(await checkOutboundUrl("http://nope.invalid", USER)).toMatchObject({ ok: false, reason: "dns_failed" });
  });

  it("allows socks5 only when proxy schemes are requested", async () => {
    expect(await checkOutboundUrl("socks5://proxy.example.com:1080", USER)).toMatchObject({
      ok: false,
      reason: "invalid_scheme",
    });
    const asProxy = await checkOutboundUrl("socks5://proxy.example.com:1080", {
      ...USER,
      allowedSchemes: PROVIDER_PROXY_URL_SCHEMES,
    });
    expect(asProxy.ok).toBe(true);
  });
});

describe("validateProviderEndpointUrls", () => {
  it("returns null for safe URLs and empty proxy", async () => {
    await expect(
      validateProviderEndpointUrls({ baseUrl: "https://api.example.com/v1", proxyUrl: "" }, false)
    ).resolves.toBeNull();
  });

  it("rejects a base URL pointing at docker-proxy, even for admins", async () => {
    await expect(
      validateProviderEndpointUrls({ baseUrl: "http://docker-proxy:2375/containers/create" }, true)
    ).resolves.toMatchObject({ reason: "private_host", message: expect.stringMatching(/^Base URL rejected/) });
  });

  it("applies the same host policy to proxy URLs as to base URLs", async () => {
    await expect(
      validateProviderEndpointUrls({ baseUrl: "https://api.example.com/v1", proxyUrl: "http://172.18.0.5:2375" }, false)
    ).resolves.toMatchObject({ message: expect.stringMatching(/^Proxy URL rejected/) });
    await expect(
      validateProviderEndpointUrls({ baseUrl: "https://api.example.com/v1", proxyUrl: "socks5://docker-proxy:2375" }, true)
    ).resolves.toMatchObject({ message: expect.stringMatching(/^Proxy URL rejected/) });
    await expect(
      validateProviderEndpointUrls({ baseUrl: "https://api.example.com/v1", proxyUrl: "http://proxy.example.com:8080/?x" }, true)
    ).resolves.toEqual({ reason: "query_not_allowed", message: "Proxy URL rejected: URL must not contain a query string or fragment" });
  });

  it.each([
    "https://api.example.com/v1?",
    "https://api.example.com/containers/create?name=x&",
    "https://api.example.com/v1#frag",
  ])("rejects base URL with query or fragment: %s", async (baseUrl) => {
    await expect(validateProviderEndpointUrls({ baseUrl }, true)).resolves.toEqual({
      reason: "query_not_allowed",
      message: "Base URL rejected: URL must not contain a query string or fragment",
    });
  });

  it("reports a hostname the resolver never answers as dns_failed instead of hanging", async () => {
    vi.useFakeTimers();
    lookupMock.mockReturnValue(new Promise(() => {}));
    const check = validateProviderEndpointUrls({ baseUrl: "https://silent.example.com/v1" }, false);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(check).resolves.toMatchObject({ reason: "dns_failed" });
    vi.useRealTimers();
  });

  it("reports a private proxy URL ahead of a base URL that did not resolve", async () => {
    lookupMock.mockRejectedValue(new Error("ENOTFOUND"));
    await expect(
      validateProviderEndpointUrls({ baseUrl: "http://internal.corp:8080/v1", proxyUrl: "socks5://10.0.0.5:1080" }, false)
    ).resolves.toMatchObject({ reason: "private_host", message: expect.stringContaining("Proxy URL") });
  });
});
