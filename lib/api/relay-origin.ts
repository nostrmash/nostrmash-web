import { getCloudflareContext } from "@opennextjs/cloudflare";

/** Operator-configured RFC1918 address on the private backend network. */
export function privateRelayOrigin(): URL {
  const raw = process.env.NOSTRMASH_RELAY_ORIGIN;
  if (!raw) throw new Error("Private Relay Manager origin required");
  const origin = new URL(raw);
  if (
    !["http:", "https:"].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    !/^(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d+\.\d+$/.test(origin.hostname)
  ) {
    throw new Error("Invalid private Relay Manager origin");
  }
  return origin;
}

export function fetchRelayOrigin(url: string, init: RequestInit): Promise<Response> {
  if (process.env.NOSTRMASH_STANDALONE === "1") {
    const target = new URL(url);
    const origin = privateRelayOrigin();
    origin.pathname = target.pathname;
    origin.search = target.search;
    return fetch(origin, { ...init, redirect: "manual" });
  }
  let env: CloudflareEnv;
  try {
    env = getCloudflareContext().env;
  } catch {
    // Next.js development and Node integration tests run outside Workers.
    return fetch(url, init);
  }
  const binding = env.RELAY_MANAGER_ORIGIN;
  if (!binding) return fetch(url, init);

  const target = new URL(url);
  target.protocol = "http:";
  target.host = "relay-manager.internal:8080";
  return binding.fetch(new Request(target, init));
}
