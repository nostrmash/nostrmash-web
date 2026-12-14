type RateLimiter = {
  limit: (options: { key: string }) => Promise<{ success: boolean }>;
};

// A single Node replica has one fixed-window table. Refuse new keys at capacity.
const buckets = new Map<string, number>();
let windowId = -1;
function allowLocal(key: string) {
  const current = Math.floor(Date.now() / 60_000);
  if (current !== windowId) {
    buckets.clear();
    windowId = current;
  }
  const count = buckets.get(key) ?? 0;
  if (key.length > 128 || count >= 120 || (!count && buckets.size >= 4096)) return false;
  buckets.set(key, count + 1);
  return true;
}

export async function allowEdgeRateLimit(key: string): Promise<boolean> {
  if (process.env.NOSTRMASH_STANDALONE === "1") return allowLocal(key);
  let env: unknown;
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    env = getCloudflareContext().env;
  } catch {
    return allowLocal(key);
  }

  const limiter = (env as { SUGGEST_RATE_LIMITER?: RateLimiter }).SUGGEST_RATE_LIMITER;
  if (!limiter || typeof limiter.limit !== "function") {
    return process.env.NODE_ENV !== "production";
  }

  try {
    const result = await limiter.limit({ key });
    return result.success;
  } catch {
    return process.env.NODE_ENV !== "production";
  }
}
