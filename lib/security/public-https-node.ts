import { Resolver } from "node:dns/promises";
import { get } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { isPrivateIp } from "next/dist/server/is-private-ip";

/** Accept only globally routed unicast addresses. Conservative exclusions also cover tunnels. */
export function publicAddress(address: string): boolean {
  const family = isIP(address);
  if (!family || isPrivateIp(address)) return false;
  if (family === 4) return !/^(?:192\.88\.99\.|192\.0\.0\.)/.test(address);
  return (
    /^[23]/i.test(address) &&
    !/^(?:2001:(?:0*:|[0-1]?[0-9a-f]{1,2}:|db8:)|2002:|3ff[ef]:)/i.test(address)
  );
}

/** Resolve once per hop, pin the socket to that answer, validate TLS against the original name. */
export async function nodePublicFetch(target: URL, init: RequestInit): Promise<Response> {
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  if (target.protocol !== "https:" || target.username || target.password)
    throw new Error("invalid_url");
  const signal = init.signal ?? AbortSignal.timeout(4000);
  signal.throwIfAborted();
  const resolver = new Resolver({ timeout: 1500, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  async function resolveFamily(family: 4 | 6) {
    try {
      const records = family === 4 ? await resolver.resolve4(host) : await resolver.resolve6(host);
      return records.map((address) => ({ address, family }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENODATA") return [];
      throw error;
    }
  }
  const answers = family
    ? [{ address: host, family }]
    : await Promise.all([resolveFamily(4), resolveFamily(6)])
        .then((records) => records.flat())
        .finally(() => {
          resolver.cancel();
          signal.removeEventListener("abort", cancel);
        });
  if (family) signal.removeEventListener("abort", cancel);
  const first = answers[0];
  if (!first || answers.some((record) => !publicAddress(record.address)))
    throw new Error("private_host");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const req = get(
      target,
      {
        agent: false,
        family: first.family,
        lookup: (_name, _options, callback) => callback(null, first.address, first.family),
        signal,
        headers: Object.fromEntries(new Headers(init.headers)),
        maxHeaderSize: 16384,
      },
      (res) => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (typeof value === "string") headers.set(key, value);
        }
        const status = res.statusCode ?? 502;
        if ([204, 205, 304].includes(status)) {
          res.resume();
          resolve(new Response(null, { status, headers }));
        } else {
          const response = new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
            status,
            headers,
          });
          Object.defineProperty(response, "url", { value: target.href });
          resolve(response);
        }
      }
    );
    req.on("error", reject);
  });
}
