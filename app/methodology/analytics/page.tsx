import Link from "@/components/app-link";
import type { Metadata } from "next";
import { z } from "zod";

import { PageHero } from "@/components/explorer/page-hero";
import { fetchApiJson } from "@/lib/api/http";
import { buildEntityMetadata } from "@/lib/seo/metadata";

const dictionary = z.object({
  version: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,30}$/),
  source: z.literal("nostrmash"),
  notes: z.string().min(1).max(800),
  metrics: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
        label: z.string().min(1).max(80),
        subject: z.string().min(1).max(80),
        unit: z.string().min(1).max(80),
        time_basis: z.enum(["lifetime", "activity window"]),
        definition: z.string().min(1).max(800),
        policy: z.string().min(1).max(800),
      })
    )
    .min(1)
    .max(40),
});

export const metadata: Metadata = buildEntityMetadata({
  title: "How engagement is counted",
  description:
    "NostrMash definitions for reactions, replies, reposts, zap receipts, and creator analytics.",
  path: "/methodology/analytics",
});

async function readDictionary() {
  try {
    const response = await fetchApiJson<unknown>("/api/v1/analytics/metrics", {
      cacheClass: "shortTtl",
      timeoutMs: 1800,
    });
    const parsed = dictionary.safeParse(response);
    if (!parsed.success) return null;
    const source = parsed.data;
    return new Set(source.metrics.map((metric) => metric.id)).size === source.metrics.length
      ? source
      : null;
  } catch {
    return null;
  }
}

export default async function AnalyticsMethodologyPage() {
  const data = await readDictionary();
  return (
    <div className="space-y-8">
      <Link
        href="/methodology"
        className="text-accent-ink inline-flex min-h-11 items-center text-sm"
      >
        ← Ranking methodology
      </Link>
      <PageHero
        eyebrow="Methodology"
        title="How engagement is counted"
        subtitle={data?.notes ?? "The NostrMash definitions are temporarily unavailable."}
      />
      {data && (
        <div className="space-y-6">
          <p className="text-ink-muted text-xs">NostrMash · Definitions v{data.version}</p>
          {(["lifetime", "activity window"] as const).map((basis) => (
            <section key={basis}>
              <h2 className="nm-title text-ink">
                {basis === "lifetime"
                  ? "Lifetime note and thread totals"
                  : "Activity in a selected window"}
              </h2>
              <dl className="border-edge/70 divide-edge/70 mt-4 divide-y border-y">
                {data.metrics
                  .filter((metric) => metric.time_basis === basis)
                  .map((metric) => (
                    <div key={metric.id} id={metric.id} className="scroll-mt-24 space-y-1 py-4">
                      <dt className="text-ink font-medium">{metric.label}</dt>
                      <dd className="text-ink-muted text-xs">
                        {metric.subject} · {metric.unit}
                      </dd>
                      <dd className="text-ink text-sm leading-6">{metric.definition}</dd>
                      <dd className="text-ink-muted text-sm leading-6">{metric.policy}</dd>
                    </div>
                  ))}
              </dl>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
