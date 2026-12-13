import { appConfig } from "@/lib/config";
import { privateRelayOrigin } from "@/lib/api/relay-origin";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (process.env.NOSTRMASH_STANDALONE !== "1") return new Response(null, { status: 404 });
  const token = process.env.NOSTRMASH_PROXY_TOKEN;
  if (!token || token.length < 32 || request.headers.get("x-nm-proxy-token") !== token)
    return new Response(null, { status: 404 });
  try {
    const targets = [
      new URL("/ready", appConfig.apiBaseUrl),
      new URL("/api/v1/relays/roles", privateRelayOrigin()),
    ];
    await Promise.all(
      targets.map(async (target) => {
        const response = await fetch(target, {
          cache: "no-store",
          redirect: "manual",
          signal: AbortSignal.timeout(1500),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error("unavailable");
      })
    );
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  } catch {
    return new Response(null, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
