import { isIP } from "node:net";

// Use the network Cloudflare actually saw. A different runner label alone
// doesn't establish a different public network.
export async function probeNetwork(baseUrl) {
  async function get(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(6000), redirect: "error" });
    if (!response.ok) throw new Error(`network lookup returned HTTP ${response.status}`);
    return response;
  }

  let ip, colo;
  for (const host of [baseUrl, "https://www.cloudflare.com"]) {
    try {
      const trace = await (await get(new URL("/cdn-cgi/trace", host))).text();
      ip = /^ip=(.+)$/m.exec(trace)?.[1]?.trim();
      colo = /^colo=([A-Z]{3})$/m.exec(trace)?.[1];
      if (ip && isIP(ip)) break;
    } catch {
      // The site can challenge its own trace endpoint during an incident.
    }
  }
  if (!ip || !isIP(ip)) throw new Error("Cloudflare did not return an egress address");
  const lookup = new URL("https://stat.ripe.net/data/network-info/data.json");
  lookup.searchParams.set("resource", ip);
  const { data } = await (await get(lookup)).json();
  const asns = Array.isArray(data?.asns) ? data.asns.map(String) : [];
  if (!asns.length || !asns.every((asn) => /^\d+$/.test(asn)) || !data.prefix)
    throw new Error("No routed network was found for this runner");
  return { asns, prefix: data.prefix, colo };
}

export function independentNetworks(first, second) {
  if (!first || !second || first.prefix === second.prefix) return false;
  return (
    !first.asns.some((asn) => second.asns.includes(asn)) ||
    Boolean(first.colo && second.colo && first.colo !== second.colo)
  );
}
