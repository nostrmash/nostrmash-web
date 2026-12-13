type Cached = { body: ArrayBuffer; headers: Headers; status: number; expires: number };
const entries = new Map<string, Cached>();
const maxBytes = 8 * 1024 * 1024;
let bytes = 0;
function drop(key: string) {
  const prior = entries.get(key);
  if (!prior) return;
  bytes -= prior.body.byteLength;
  entries.delete(key);
}

const localCache = {
  async match(key: Request) {
    const row = entries.get(key.url);
    if (!row) return;
    if (row.expires <= Date.now()) {
      drop(key.url);
      return;
    }
    entries.delete(key.url);
    entries.set(key.url, row);
    return new Response(row.body.slice(0), { headers: row.headers, status: row.status });
  },
  async put(key: Request, response: Response) {
    const body = await response.arrayBuffer();
    if (body.byteLength > maxBytes || key.url.length > 8192) return;
    drop(key.url);
    while (entries.size >= 128 || bytes + body.byteLength > maxBytes) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      drop(oldest);
    }
    const ttl = response.status === 200 ? 86400 : 60;
    entries.set(key.url, {
      body,
      headers: new Headers(response.headers),
      status: response.status,
      expires: Date.now() + ttl * 1000,
    });
    bytes += body.byteLength;
  },
};

export function mediaResponseCache() {
  if (process.env.NOSTRMASH_STANDALONE === "1") return localCache;
  return (globalThis.caches as CacheStorage & { default?: Cache })?.default;
}
