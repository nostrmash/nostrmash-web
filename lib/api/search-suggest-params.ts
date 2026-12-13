const MAX_QUERY_LENGTH = 64;
const MIN_LIMIT = 1;
const MAX_LIMIT = 20;
const DEFAULT_LIMIT = 8;

export function clampSuggestQuery(raw: string): string {
  return raw.trim().slice(0, MAX_QUERY_LENGTH);
}

export function clampSuggestLimit(raw: string | null): number {
  const parsed = Number.parseInt(raw ?? String(DEFAULT_LIMIT), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, parsed));
}

type HeaderReader = { get(name: string): string | null };

/** The reverse proxy replaces both private headers from its authenticated upstream configuration. */
export function standaloneVisitor(headers: HeaderReader): string | undefined {
  const credential = process.env.NOSTRMASH_PROXY_TOKEN;
  if (!credential || credential.length < 32 || headers.get("x-nm-proxy-token") !== credential)
    return;
  return forwardableClientIp(headers.get("x-nm-client-ip") ?? "");
}

export function clientIpFromRequest(headers: Headers): string {
  if (process.env.NOSTRMASH_STANDALONE === "1") return standaloneVisitor(headers) ?? "unknown";
  const cfConnectingIp = headers.get("cf-connecting-ip")?.trim();
  if (cfConnectingIp) return cfConnectingIp;

  const forwardedFor = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwardedFor) return forwardedFor;

  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  return "unknown";
}

/** Header the API trusts only from our own Worker subrequests. */
export const VISITOR_IP_HEADER = "X-NostrMash-Visitor-IP";

/**
 * Address safe to send as the visitor. Cloudflare rejects missing, loopback,
 * and other non-public values with error 1000, which fails the subrequest.
 */
export function forwardableClientIp(ip: string): string | undefined {
  const trimmed = ip.trim();
  if (!/^[\da-f:.]+$/i.test(trimmed)) return undefined;
  const v4 = /^(?:\d{1,3}\.){3}\d{1,3}$/.exec(trimmed);
  if (v4) {
    const octets = trimmed.split(".").map((octet) => Number(octet));
    if (octets.some((octet) => octet > 255)) return undefined;
    const a = octets[0];
    const b = octets[1];
    if (a === undefined || b === undefined) return undefined;
    if (a === 0 || a === 10 || a === 127) return undefined;
    if (a === 169 && b === 254) return undefined;
    if (a === 172 && b >= 16 && b <= 31) return undefined;
    if (a === 192 && b === 168) return undefined;
    return trimmed;
  }
  if (!trimmed.includes(":")) return undefined;
  const lower = trimmed.toLowerCase();
  if (
    lower === "::1" ||
    lower.startsWith("fe80:") ||
    lower.startsWith("fc") ||
    lower.startsWith("fd")
  ) {
    return undefined;
  }
  if (lower.startsWith("::ffff:")) return forwardableClientIp(trimmed.slice("::ffff:".length));
  return trimmed;
}

/**
 * Headers that keep a server render on the visitor's rate-limit bucket.
 *
 * Same-zone Worker subrequests copy `X-Real-IP` into `CF-Connecting-IP` at
 * the origin. Cross-zone subrequests replace `CF-Connecting-IP` with one
 * shared Worker address, so the API reads `X-NostrMash-Visitor-IP` (and the
 * existing `X-Forwarded-For`) only for that address when `CF-Worker` is our zone.
 */
export function visitorForwardHeaders(ip: string): Record<string, string> {
  return {
    "X-Forwarded-For": ip,
    "CF-Connecting-IP": ip,
    "X-Real-IP": ip,
    [VISITOR_IP_HEADER]: ip,
  };
}
