/**
 * Outbound URL guard for user-supplied provider endpoints.
 *
 * Every URL a user can store and have the dashboard or CLIProxyAPI call must
 * pass through here. The Docker API is isolated on its own network (see
 * infrastructure/docker-compose.yml); this guard keeps non-admin users away
 * from everything else that is not on the public internet.
 *
 * Policy: admins may target any address except cloud metadata and the stack's
 * own infrastructure services. Non-admins may only target public addresses.
 */
import { lookup } from "dns/promises";
import { BlockList, isIP } from "net";

type Subnet = readonly [address: string, prefix: number];

function blockListOf(subnets: readonly Subnet[]): BlockList {
  const list = new BlockList();
  for (const [address, prefix] of subnets) {
    list.addSubnet(address, prefix, isIP(address) === 6 ? "ipv6" : "ipv4");
  }
  return list;
}

/**
 * Link-local ranges and cloud instance-metadata endpoints: AWS/GCP/Azure,
 * ECS task credentials (169.254.170.2), Alibaba, Oracle. Blocked for every role.
 */
const LINK_LOCAL_AND_METADATA: readonly Subnet[] = [
  ["169.254.0.0", 16],
  ["fe80::", 10],
  ["100.100.100.200", 32],
  ["192.0.0.192", 32],
  ["fd00:ec2::254", 128],
];

/** Every non-public range: loopback, private, CGNAT, 6to4, NAT64, IPv4-compatible, multicast, reserved. */
const NON_PUBLIC: readonly Subnet[] = [
  ...LINK_LOCAL_AND_METADATA,
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  ["::", 96],
  ["2002::", 16],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["fc00::", 7],
  ["ff00::", 8],
];

const BLOCKED_FOR_ADMINS = blockListOf(LINK_LOCAL_AND_METADATA);
const BLOCKED_FOR_USERS = blockListOf(NON_PUBLIC);

/**
 * The stack's own infrastructure services. Never valid provider endpoints for
 * anyone: docker-proxy is root on the host, postgres holds every secret.
 */
const INFRASTRUCTURE_HOSTS: Record<string, true> = {
  "docker-proxy": true,
  "cliproxyapi-docker-proxy": true,
  postgres: true,
  "cliproxyapi-postgres": true,
  dashboard: true,
  "cliproxyapi-dashboard": true,
};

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
  /** Admin-owned endpoints may target local and private addresses. */
  allowPrivate: boolean;
  allowedSchemes?: readonly string[];
}

/** A resolver that never answers must not stall a request past the fetch timeouts that follow it. */
const DNS_LOOKUP_TIMEOUT_MS = 3_000;

function lookupAddresses(hostname: string): Promise<string[]> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error("DNS lookup timed out")), DNS_LOOKUP_TIMEOUT_MS);
  return Promise.race([lookup(hostname, { all: true }), timeout.promise])
    .then((entries) => entries.map((entry) => entry.address))
    .finally(() => clearTimeout(timer));
}

function isBlockedAddress(ip: string, allowPrivate: boolean): boolean {
  const family = isIP(ip);
  if (family === 0) return true;
  return (allowPrivate ? BLOCKED_FOR_ADMINS : BLOCKED_FOR_USERS).check(ip, family === 6 ? "ipv6" : "ipv4");
}

/**
 * Validate a user-supplied outbound URL: scheme allowlist, no query or
 * fragment, no infrastructure host, and every resolved address allowed for
 * the caller's role.
 *
 * Query strings and fragments are always rejected: CLIProxyAPI appends the
 * upstream path (e.g. `/chat/completions`) to the stored URL, so a `?` would
 * turn that path into a query parameter and let the caller pick any path.
 */
export async function checkOutboundUrl(raw: string, options: OutboundUrlOptions): Promise<OutboundUrlCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (!(options.allowedSchemes ?? PROVIDER_BASE_URL_SCHEMES).includes(url.protocol)) {
    return { ok: false, reason: "invalid_scheme" };
  }

  if (raw.includes("?") || raw.includes("#")) {
    return { ok: false, reason: "query_not_allowed" };
  }

  // A trailing dot is the absolute form of the same name (Docker DNS resolves `postgres.`).
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!hostname) return { ok: false, reason: "invalid_url" };
  if (INFRASTRUCTURE_HOSTS[hostname]) return { ok: false, reason: "private_host", hostname };

  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      addresses = await lookupAddresses(hostname);
    } catch {
      return { ok: false, reason: "dns_failed", hostname };
    }
  }

  const blocked = addresses.find((ip) => isBlockedAddress(ip, options.allowPrivate));
  if (blocked !== undefined) {
    return { ok: false, reason: "private_host", hostname, resolvedIp: blocked === hostname ? undefined : blocked };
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

export interface EndpointUrlRejection {
  reason: OutboundUrlRejection;
  message: string;
}

/**
 * Validate the URLs of a custom provider before it is stored and synced to
 * CLIProxyAPI. Base and proxy URLs share one host policy; only the scheme list
 * differs. Returns a rejection with a user-facing message, or null when all are safe.
 * A URL that is definitely not allowed is reported ahead of one that merely did not
 * resolve, so `dns_failed` means no URL was found to be unsafe.
 */
export async function validateProviderEndpointUrls(
  input: { baseUrl?: string | null; proxyUrl?: string | null },
  allowPrivate: boolean
): Promise<EndpointUrlRejection | null> {
  const endpoints = [
    { label: "Base URL", value: input.baseUrl?.trim(), allowedSchemes: PROVIDER_BASE_URL_SCHEMES },
    { label: "Proxy URL", value: input.proxyUrl?.trim(), allowedSchemes: PROVIDER_PROXY_URL_SCHEMES },
  ];
  let unresolved: EndpointUrlRejection | null = null;
  for (const { label, value, allowedSchemes } of endpoints) {
    if (!value) continue;
    const check = await checkOutboundUrl(value, { allowPrivate, allowedSchemes });
    if (check.ok) continue;
    const rejection = { reason: check.reason, message: `${label} rejected: ${describeOutboundUrlRejection(check.reason)}` };
    if (check.reason !== "dns_failed") return rejection;
    unresolved ??= rejection;
  }
  return unresolved;
}

export function getFetchNetworkErrorMessage(fetchError: Error, hostname: string): string {
  const cause = "cause" in fetchError && fetchError.cause && typeof fetchError.cause === "object"
    ? fetchError.cause as Record<string, unknown>
    : null;

  switch (typeof cause?.code === "string" ? cause.code : null) {
    case "ENETUNREACH":
      return hostname.startsWith("[")
        ? "IPv6 network unreachable from the dashboard container"
        : "Network unreachable from the dashboard container";
    case "EHOSTUNREACH":
      return "Host unreachable from the dashboard container";
    case "ECONNREFUSED":
      return "Connection refused by the provider endpoint";
    case "ETIMEDOUT":
      return "Connection to the provider timed out";
    default:
      return "Network error: unable to reach the provider";
  }
}
