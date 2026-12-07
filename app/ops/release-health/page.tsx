import { getCloudflareContext } from "@opennextjs/cloudflare";
import { headers } from "next/headers";
import { notFound } from "next/navigation";

import { appConfig } from "@/lib/config";
import { releaseCommit } from "@/lib/deploy/release-identity";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

export default async function ReleaseHealthPage() {
  const sha = await releaseCommit((await headers()).get("authorization"));
  if (!sha) notFound();
  const version = getCloudflareContext().env.CF_VERSION_METADATA;
  if (!version?.id || version.tag !== sha.slice(0, 16)) {
    throw new Error("The requested release is not serving yet.");
  }
  // Check a fresh read through the same API path used by the hashtag page.
  // Cloudflare applies a separate policy to the API's infrastructure endpoints.
  const url = new URL("/api/v1/discovery/hashtags/nostr/notes", appConfig.apiBaseUrl);
  url.search = new URLSearchParams({ window: "24h", limit: "1" }).toString();
  const response = await fetch(url, {
    cache: "no-store",
    // Reject redirects via response.ok on the current Workers compatibility date.
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
    headers: { Accept: "application/json" },
  });
  if (!response.ok || !Array.isArray((await response.json()).notes)) {
    throw new Error(
      `The NostrMash hashtag API did not return notes data (HTTP ${response.status}).`
    );
  }
  return (
    <p data-ready-commit={sha} data-worker-version={version.id}>
      Release is ready.
    </p>
  );
}
