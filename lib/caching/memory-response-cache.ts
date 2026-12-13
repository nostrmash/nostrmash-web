type Cached = { body: ArrayBuffer; headers: Headers; status: number; expires: number };
export function createResponseCache(
  maxEntries: number,
  maxBytes: number,
  ttlSeconds: (status: number) => number
) {
  const entries = new Map<string, Cached>();

  let bytes = 0;
  function drop(key: string) {
    const prior = entries.get(key);
    if (!prior) return;
    bytes -= prior.body.byteLength;
    entries.delete(key);
  }

  return {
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
      while (entries.size >= maxEntries || bytes + body.byteLength > maxBytes) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        drop(oldest);
      }
      const ttl = ttlSeconds(response.status);
      entries.set(key.url, {
        body,
        headers: new Headers(response.headers),
        status: response.status,
        expires: Date.now() + ttl * 1000,
      });
      bytes += body.byteLength;
    },
  };
}
