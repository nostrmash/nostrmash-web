import { BlockList, isIP } from "node:net";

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
  function parse(network) {
    if (!Array.isArray(network?.asns) || !network.asns.length) return null;
    if (!network.asns.every((asn) => typeof asn === "string" && /^\d+$/.test(asn))) return null;
    const parts = typeof network.prefix === "string" ? network.prefix.split("/") : [];
    if (parts.length !== 2) return null;
    const [address, bits] = parts;
    const family = isIP(address ?? "");
    if (!family || !/^\d+$/.test(bits ?? "") || Number(bits) > (family === 4 ? 32 : 128))
      return null;
    return { address, bits: Number(bits), type: family === 4 ? "ipv4" : "ipv6" };
  }
  const a = parse(first);
  const b = parse(second);
  if (!a || !b || first.asns.some((asn) => second.asns.includes(asn))) return false;
  const [broader, narrower] = a.bits <= b.bits ? [a, b] : [b, a];
  const range = new BlockList();
  range.addSubnet(broader.address, broader.bits, broader.type);
  return !range.check(narrower.address, narrower.type);
}
