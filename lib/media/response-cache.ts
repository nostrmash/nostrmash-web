import { createResponseCache } from "@/lib/caching/memory-response-cache";
const localCache = createResponseCache(128, 8 * 1024 * 1024, (status) =>
  status === 200 ? 86400 : 60
);
export function mediaResponseCache() {
  if (process.env.NOSTRMASH_STANDALONE === "1") return localCache;
  return (globalThis.caches as CacheStorage & { default?: Cache })?.default;
}
