import { getCloudflareContext } from "@opennextjs/cloudflare";
import { headers } from "next/headers";
import { notFound } from "next/navigation";

import { releaseCommit } from "@/lib/deploy/release-identity";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

export default async function ReleaseHealthPage({
  searchParams,
}: {
  searchParams: Promise<{ sha?: string | string[] }>;
}) {
  const identity = await releaseCommit((await headers()).get("authorization"));
  const { sha } = await searchParams;
  if (!identity || typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) notFound();
  const version = getCloudflareContext().env.CF_VERSION_METADATA;
  if (!version?.id || version.tag !== sha.slice(0, 16)) {
    throw new Error("The requested release is not serving yet.");
  }
  return (
    <p data-ready-commit={sha} data-worker-version={version.id}>
      Release is ready.
    </p>
  );
}
