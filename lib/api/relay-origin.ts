import { getCloudflareContext } from "@opennextjs/cloudflare";

export function fetchRelayOrigin(url: string, init: RequestInit): Promise<Response> {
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
