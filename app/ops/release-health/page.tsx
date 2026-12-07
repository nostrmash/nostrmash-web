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
  // Check a fresh read of this deployment's configured backend, including its
  // database readiness. No incoming headers are forwarded.
  const response = await fetch(new URL("/ready", appConfig.apiBaseUrl), {
    cache: "no-store",
    // Reject redirects via response.ok on the current Workers compatibility date.
    redirect: "manual",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok || (await response.json()).status !== "ready") {
    throw new Error("The NostrMash API is not ready.");
  }
  return (
    <p data-ready-commit={sha} data-worker-version={version.id}>
      Release is ready.
    </p>
  );
}
