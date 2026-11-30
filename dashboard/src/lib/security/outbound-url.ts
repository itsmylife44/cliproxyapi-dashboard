/**
 * Outbound URL guard for user-supplied provider endpoints.
 *
 * Every URL a (possibly non-admin) user can store and have the dashboard or
 * CLIProxyAPI call must pass through here. Without it, a guest account could
 * point a custom provider at internal services on the Docker network
 * (docker-proxy, postgres, ...) and turn CLIProxyAPI into an SSRF primitive.
 */
import { lookup } from "dns/promises";

/**
 * Cloud instance-metadata endpoints. Always blocked regardless of
 * ALLOW_LOCAL_PROVIDER_URLS — unblocking these enables credential theft on
 * AWS/GCP/Azure/Alibaba/Oracle.
 */
function isCloudMetadataIPv4(a: number, b: number, c: number, d: number): boolean {
  // 169.254.169.254 (AWS, GCP, Azure, OpenStack, DigitalOcean, Oracle)
  if (a === 169 && b === 254 && c === 169 && d === 254) return true;
  // 100.100.100.200 (Alibaba Cloud)
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

/**
 * Normalize an IPv6 literal to lowercase and expand `::` to explicit zero groups
 * so we can do exact prefix/equality comparisons without worrying about the many
 * textual forms the same address can take (e.g. `fd00:ec2::254` vs
 * `fd00:ec2:0:0:0:0:0:254`).
 * Returns null if the input is not a syntactically valid IPv6 literal.
 */
function expandIPv6(raw: string): string | null {
  const value = raw.toLowerCase().replace(/^\[|\]$/g, "");
  if (!value.includes(":")) return null;

  // Split on the `::` shorthand (at most one occurrence).
  const parts = value.split("::");
  if (parts.length > 2) return null;

  const [headPart = "", tailPart = ""] = parts;
  const head = headPart === "" ? [] : headPart.split(":");
  const tail = parts.length === 2 && tailPart !== "" ? tailPart.split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  if (parts.length === 1 && head.length !== 8) return null;
  if (parts.length === 2 && missing < 1) return null;

  const groups = [...head, ...Array(missing).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, "0")).join(":");
}

/**
 * IPv6 cloud instance-metadata endpoints. Always blocked regardless of
 * ALLOW_LOCAL_PROVIDER_URLS.
 */
function isCloudMetadataIPv6(expanded: string): boolean {
  // AWS EC2 IMDSv2 over IPv6: fd00:ec2::254
  if (expanded === "fd00:0ec2:0000:0000:0000:0000:0000:0254") return true;
  return false;
}

function isPrivateIPv4(a: number, b: number): boolean {
  if (a === 10) return true;                          // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true;   // 172.16.0.0/12
  if (a === 192 && b === 168) return true;            // 192.168.0.0/16
  if (a === 169 && b === 254) return true;            // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 127) return true;                         // 127.0.0.0/8
  if (a === 0) return true;                           // 0.0.0.0/8
  return false;
}

/**
 * Docker Compose service hostnames that are safe to reach from inside the network.
 * These resolve to private IPs but are trusted internal services, not SSRF targets.
 */
export const ALLOWED_INTERNAL_HOSTS = new Set([
  "perplexity-sidecar",
  "cliproxyapi",
]);

/**
 * Block SSRF. Returns true when the hostname MUST be rejected.
 * When `allowLocal` is set, localhost/RFC1918/link-local are permitted, but
 * cloud-metadata addresses remain blocked unconditionally.
 */
export function isPrivateHost(hostname: string, allowLocal: boolean): boolean {
  const lower = hostname.toLowerCase();

  if (ALLOWED_INTERNAL_HOSTS.has(lower)) {
    return false;
  }

  // IPv4 literal
  const ipv4Match = lower.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (isCloudMetadataIPv4(a, b, c, d)) return true;
    if (allowLocal) return false;
    return isPrivateIPv4(a, b);
  }

  if (lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "0.0.0.0") {
    return !allowLocal;
  }

  // IPv6 (strip brackets for URL-style [::1])
  const ipv6 = lower.replace(/^\[|\]$/g, "");
  const expanded = expandIPv6(ipv6);
  if (expanded && isCloudMetadataIPv6(expanded)) return true;
  if (ipv6 === "::1" || ipv6.startsWith("fe80:") || ipv6.startsWith("fc") || ipv6.startsWith("fd")) {
    return !allowLocal;
  }

  // IPv4-mapped IPv6: ::ffff:A.B.C.D (dotted) or ::ffff:AABB:CCDD (hex)
  const dottedMatch = ipv6.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dottedMatch) {
    const a = Number(dottedMatch[1]);
    const b = Number(dottedMatch[2]);
    const c = Number(dottedMatch[3]);
    const d = Number(dottedMatch[4]);
    if (isCloudMetadataIPv4(a, b, c, d)) return true;
    if (allowLocal) return false;
    return isPrivateIPv4(a, b);
  }
  const hexMatch = ipv6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMatch) {
    const [, hiPart, loPart] = hexMatch;
    if (!hiPart || !loPart) return true; // fail closed: unparseable mapped IPv6 is treated as private
    const hi = parseInt(hiPart, 16);
    const lo = parseInt(loPart, 16);
    const a = (hi >> 8) & 0xff;
    const b = hi & 0xff;
    const c = (lo >> 8) & 0xff;
    const d = lo & 0xff;
    if (isCloudMetadataIPv4(a, b, c, d)) return true;
    if (allowLocal) return false;
    return isPrivateIPv4(a, b);
  }

  return false;
}

export function isIPv6Literal(hostname: string): boolean {
  const value = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // URL.hostname returns bracket-less IPv6 for valid URLs, keep bracket stripping for safety.
  // We only need a reliable literal detector to skip DNS lookup; private/public decision is handled elsewhere.
  return value.includes(":");
}

export function getFetchNetworkErrorMessage(fetchError: Error, hostname: string): string {
  const cause = "cause" in fetchError && fetchError.cause && typeof fetchError.cause === "object"
    ? fetchError.cause as Record<string, unknown>
    : null;

  const code = typeof cause?.code === "string" ? cause.code : null;
  const isIPv6Host = isIPv6Literal(hostname);

  if (code === "ENETUNREACH") {
    return isIPv6Host
      ? "IPv6 network unreachable from the dashboard container"
      : "Network unreachable from the dashboard container";
  }

  if (code === "EHOSTUNREACH") {
    return "Host unreachable from the dashboard container";
  }

  if (code === "ECONNREFUSED") {
    return "Connection refused by the provider endpoint";
  }

  if (code === "ETIMEDOUT") {
    return "Connection to the provider timed out";
  }

  return "Network error: unable to reach the provider";
}

/**
 * Check if a resolved IP address is private/internal.
 * Used after DNS resolution to prevent DNS rebinding attacks.
 */
export function isPrivateResolvedIP(ip: string, allowLocal: boolean): boolean {
  // IPv4
  const ipv4Match = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    const c = Number(ipv4Match[3]);
    const d = Number(ipv4Match[4]);
    if (isCloudMetadataIPv4(a, b, c, d)) return true;
    if (allowLocal) return false;
    return isPrivateIPv4(a, b);
  }

  // IPv6 loopback and private ranges
  const normalized = ip.toLowerCase();
  const expanded = expandIPv6(normalized);
  if (expanded && isCloudMetadataIPv6(expanded)) return true;
  if (normalized === "::1" || normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) {
    return !allowLocal;
  }

  // IPv4-mapped IPv6
  const mappedMatch = normalized.match(/^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (mappedMatch) {
    const a = Number(mappedMatch[1]);
    const b = Number(mappedMatch[2]);
    const c = Number(mappedMatch[3]);
    const d = Number(mappedMatch[4]);
    if (isCloudMetadataIPv4(a, b, c, d)) return true;
    if (allowLocal) return false;
    return isPrivateIPv4(a, b);
  }

  return false;
}

/**
 * Internal service hostnames that must never be reachable from a user-supplied
 * URL, even when ALLOW_LOCAL_PROVIDER_URLS is enabled. docker-proxy exposes the
 * Docker Engine API (container create/start) and is effectively root on the host.
 */
const ALWAYS_BLOCKED_HOSTS = new Set([
  "docker-proxy",
  "cliproxyapi-docker-proxy",
  "postgres",
  "cliproxyapi-postgres",
  "dashboard",
  "cliproxyapi-dashboard",
]);

export const PROVIDER_BASE_URL_SCHEMES: readonly string[] = ["http:", "https:"];
export const PROVIDER_PROXY_URL_SCHEMES: readonly string[] = ["http:", "https:", "socks5:", "socks5h:"];

export type OutboundUrlRejection =
  | "invalid_url"
  | "invalid_scheme"
  | "query_not_allowed"
  | "private_host"
  | "dns_failed";

export type OutboundUrlCheck =
  | { ok: true; url: URL }
  | { ok: false; reason: OutboundUrlRejection; hostname?: string; resolvedIp?: string };

export interface OutboundUrlOptions {
  /** Allow any localhost / RFC1918 / link-local target (cloud metadata stays blocked). */
  allowLocal: boolean;
  /**
   * Specific local targets that are allowed even when `allowLocal` is false.
   * Entries are `host` or `host:port` (lowercase). Cloud metadata and the
   * stack's own infrastructure hosts are never allowed.
   */
  allowedLocalHosts?: readonly string[];
  allowedSchemes?: readonly string[];
  /**
   * Reject URLs carrying a query string or fragment. CLIProxyAPI builds upstream
   * URLs by appending a path (e.g. `/chat/completions`) to the base URL, so a
   * `?` in the base URL turns the appended path into a query parameter and lets
   * the caller pick an arbitrary upstream path.
   */
  rejectQueryAndFragment?: boolean;
}

function isAllowlistedLocalHost(url: URL, allowedLocalHosts: readonly string[] | undefined): boolean {
  if (!allowedLocalHosts || allowedLocalHosts.length === 0) return false;
  const hostname = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "");
  return allowedLocalHosts.includes(hostname) || allowedLocalHosts.includes(`${hostname}:${port}`);
}

/**
 * Validate a user-supplied outbound URL: scheme allowlist, optional query/fragment
 * block, private/internal host block, and a DNS resolution check against
 * rebinding to private addresses.
 */
export async function checkOutboundUrl(raw: string, options: OutboundUrlOptions): Promise<OutboundUrlCheck> {
  const allowedSchemes = options.allowedSchemes ?? PROVIDER_BASE_URL_SCHEMES;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (!allowedSchemes.includes(url.protocol)) {
    return { ok: false, reason: "invalid_scheme" };
  }

  if (options.rejectQueryAndFragment && (raw.includes("?") || raw.includes("#"))) {
    return { ok: false, reason: "query_not_allowed" };
  }

  const hostname = url.hostname.toLowerCase();
  if (!hostname) {
    return { ok: false, reason: "invalid_url" };
  }

  if (ALWAYS_BLOCKED_HOSTS.has(hostname)) {
    return { ok: false, reason: "private_host", hostname };
  }

  const allowLocal = options.allowLocal || isAllowlistedLocalHost(url, options.allowedLocalHosts);

  if (isPrivateHost(hostname, allowLocal)) {
    return { ok: false, reason: "private_host", hostname };
  }

  const isIpLiteral = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(hostname) || isIPv6Literal(hostname);
  if (!isIpLiteral && !ALLOWED_INTERNAL_HOSTS.has(hostname)) {
    try {
      const resolved = await lookup(hostname, { all: true });
      for (const entry of resolved) {
        if (isPrivateResolvedIP(entry.address, allowLocal)) {
          return { ok: false, reason: "private_host", hostname, resolvedIp: entry.address };
        }
      }
    } catch {
      return { ok: false, reason: "dns_failed", hostname };
    }
  }

  return { ok: true, url };
}

export function describeOutboundUrlRejection(reason: OutboundUrlRejection): string {
  switch (reason) {
    case "invalid_url":
      return "Invalid URL";
    case "invalid_scheme":
      return "Unsupported URL scheme";
    case "query_not_allowed":
      return "URL must not contain a query string or fragment";
    case "private_host":
      return "Cannot connect to private or localhost addresses";
    case "dns_failed":
      return "Could not resolve hostname";
  }
}

/** Which local targets a given user may point a custom provider at. */
export interface ProviderUrlPolicy {
  allowLocal: boolean;
  allowedLocalHosts: readonly string[];
}

/**
 * Admins may target any local address when ALLOW_LOCAL_PROVIDER_URLS is on.
 * Non-admins never get blanket local access: they may only use the local hosts
 * the operator listed in ALLOWED_LOCAL_PROVIDER_HOSTS (e.g. an Ollama endpoint).
 */
export function providerUrlPolicyFor(
  isAdmin: boolean,
  config: { allowLocalProviderUrls: boolean; allowedLocalProviderHosts: readonly string[] }
): ProviderUrlPolicy {
  return {
    allowLocal: isAdmin && config.allowLocalProviderUrls,
    allowedLocalHosts: config.allowedLocalProviderHosts,
  };
}

/**
 * Validate the URLs of a custom provider before it is stored and synced to
 * CLIProxyAPI. Returns a user-facing error message, or null when all are safe.
 */
export async function validateProviderEndpointUrls(
  input: { baseUrl?: string | null; proxyUrl?: string | null },
  policy: ProviderUrlPolicy
): Promise<string | null> {
  if (input.baseUrl) {
    const check = await checkOutboundUrl(input.baseUrl, {
      ...policy,
      allowedSchemes: PROVIDER_BASE_URL_SCHEMES,
      rejectQueryAndFragment: true,
    });
    if (!check.ok) return `Base URL rejected: ${describeOutboundUrlRejection(check.reason)}`;
  }
  if (input.proxyUrl && input.proxyUrl.trim() !== "") {
    const check = await checkOutboundUrl(input.proxyUrl.trim(), {
      ...policy,
      allowedSchemes: PROVIDER_PROXY_URL_SCHEMES,
      rejectQueryAndFragment: true,
    });
    if (!check.ok) return `Proxy URL rejected: ${describeOutboundUrlRejection(check.reason)}`;
  }
  return null;
}
