import { allowEdgeRateLimit } from "@/lib/api/edge-rate-limit";
import { clientIpFromRequest } from "@/lib/api/search-suggest-params";

let active = 0;

/** Cache hits stay cheap. Never queue unbounded work behind slow remote hosts. */
export async function withMediaBudget(
  request: Request,
  work: (signal: AbortSignal) => Promise<Response>
) {
  const key = new URL(request.url).pathname + ":" + clientIpFromRequest(request.headers);
  if (!(await allowEdgeRateLimit(key))) return unavailable(429);
  if (active >= 6) return unavailable(503);
  active++;
  try {
    return await work(AbortSignal.any([request.signal, AbortSignal.timeout(6000)]));
  } finally {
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
