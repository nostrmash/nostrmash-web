import { allowEdgeRateLimit } from "@/lib/api/edge-rate-limit";
import { clientIpFromRequest } from "@/lib/api/search-suggest-params";

let active = 0;
const inFlight = new Map<string, { result: Promise<Response>; followers: number }>();

/** Cache hits stay cheap. Never queue unbounded work behind slow remote hosts. */
export async function withMediaBudget(
  request: Request,
  cacheKey: Request,
  work: (signal: AbortSignal) => Promise<Response>
) {
  const key = new URL(request.url).pathname + ":" + clientIpFromRequest(request.headers);
  if (!(await allowEdgeRateLimit(key))) return unavailable(429);
  // Workerd streams and fetch promises belong to their initiating request.
  // Standalone can share a bounded response among identical in-flight misses.
  const range = request.headers.get("range") ?? "";
  const identity =
    process.env.NOSTRMASH_STANDALONE === "1" && cacheKey.url.length < 8192 && range.length < 80
      ? JSON.stringify([cacheKey.url, range])
      : undefined;
  const existing = identity ? inFlight.get(identity) : undefined;
  if (existing) {
    if (existing.followers >= 8) return unavailable(503);
    existing.followers++;
    return (await existing.result).clone();
  }
  if (active >= 6) return unavailable(503);
  active++;
  try {
    const result = work(AbortSignal.any([request.signal, AbortSignal.timeout(6000)]));
    if (!identity) return await result;
    inFlight.set(identity, { result, followers: 0 });
    return (await result).clone();
  } finally {
    if (identity) inFlight.delete(identity);
    active--;
  }
}

function unavailable(status: number) {
  return new Response(null, {
    status,
    headers: { "cache-control": "private, no-store", "retry-after": "10" },
  });
}

export function mediaCacheKey(route: URL, target: URL, width?: number): Request {
  const key = new URL(route.pathname, route.origin);
  const source = new URL(target);
  source.hash = "";
  key.searchParams.set("src", source.href);
  if (width) key.searchParams.set("w", String(width));
  return new Request(key);
}
