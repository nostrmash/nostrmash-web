import type { Metadata } from "next";
import { connection } from "next/server";
import { Suspense } from "react";

import { PageHero } from "@/components/explorer/page-hero";
import { getDeploymentCapabilities } from "@/lib/api/deployment-capability";

export const metadata: Metadata = {
  title: "Developers",
  description: "The public NostrMash read API and Open Ranking provider.",
  alternates: { canonical: "/developers" },
};

const BASE = "https://api.nostrmash.com";
const OPEN_RANKING_CAPABILITIES = `${BASE}/.well-known/open-ranking.json`;
const OPEN_RANKING_EXAMPLE = `curl -fsS '${BASE}/rank/pubkeys' \
  -H 'Content-Type: application/json' \
  --data '{"pubkeys":["32e1827635450ebb3c5a7d12c1f8e7b2b514439ac10a67eef3d9fd9c5c68e245"]}'`;

const EXAMPLES = [
  {
    label: "Homepage briefing data",
    path: "/api/v1/discovery/home?window=24h",
  },
  {
    label: "Topics moving faster than their recent pace",
    path: "/api/v1/hashtags/emerging",
  },
  {
    label: "Links moving faster than their recent pace",
    path: "/api/v1/discovery/domains/emerging",
  },
  {
    label: "A saved overview for one UTC day",
    path: "/api/v1/discovery/archive/{date}",
  },
  {
    label: "Relays added to or dropped from the index",
    path: "/api/v1/relays/coverage-changes",
  },
  {
    label: "Author posting hours",
    path: "/api/v1/authors/{pubkey}/analytics/posting-patterns?window=30d",
  },
  {
    label: "Where one event was seen",
    path: "/api/v1/events/{id}/seen-on",
  },
];

const CAPABILITY_FEATURES = {
  search_and_discovery: "Search and discovery",
  network_statistics: "Network statistics",
  communities: "Communities",
};

const SUPPORT_LABEL = {
  supported: "Supported",
  temporarily_unavailable: "Temporarily unavailable",
  unsupported: "Unsupported by this deployment",
  unknown: "Unknown",
};

const COVERAGE_LABEL = {
  available: "Coverage available",
  partial: "Partial coverage",
  unknown: "Historical coverage unknown",
  outside_retained_window: "Outside retained history",
  empty: "Empty for the reported coverage",
};

async function DeploymentCapabilities() {
  await connection();
  const report = await getDeploymentCapabilities();
  if (report.outcome !== "reported") {
    return <p>{SUPPORT_LABEL[report.outcome]}</p>;
  }
  return (
    <dl className="space-y-2">
      {Object.entries(CAPABILITY_FEATURES).map(([key, label]) => {
        const status = report.features[key as keyof typeof CAPABILITY_FEATURES];
        return (
          <div className="flex flex-wrap gap-x-3" key={key}>
            <dt className="text-ink">{label}</dt>
            <dd>
              {SUPPORT_LABEL[status?.support ?? "unknown"]}
              {status?.support === "supported" ? ` · ${COVERAGE_LABEL[status.coverage]}` : null}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export default function DevelopersPage() {
  return (
    <article className="space-y-8">
      <PageHero
        eyebrow="Developers"
        title="Read the index"
        subtitle="JSON over HTTPS. No key required for these reads."
      />
      <div className="text-ink-soft max-w-[46rem] space-y-4 text-base leading-7">
        <p>
          The public API is <span className="text-ink">{BASE}</span>. A busy index answers with HTTP
          429; wait and retry. Paths that take a pubkey or an event id are reads of public events.
        </p>
        <ul className="space-y-3">
          {EXAMPLES.map((example) => (
            <li key={example.path}>
              <p className="text-ink text-sm">{example.label}</p>
              <code className="text-ink-muted mt-1 block text-xs break-all">
                {`GET ${BASE}${example.path}`}
              </code>
            </li>
          ))}
        </ul>
      </div>
      <section
        aria-labelledby="deployment-capabilities-heading"
        className="text-ink-soft max-w-[46rem] space-y-3 text-base leading-7"
      >
        <h2 id="deployment-capabilities-heading" className="text-ink text-xl font-semibold">
          Deployment capabilities
        </h2>
        <Suspense fallback={<p>Checking deployment capabilities…</p>}>
          <DeploymentCapabilities />
        </Suspense>
      </section>
      <section
        id="open-ranking"
        aria-labelledby="open-ranking-heading"
        className="text-ink-soft max-w-[46rem] space-y-4 text-base leading-7"
      >
        <h2 id="open-ranking-heading" className="text-ink text-xl font-semibold">
          Open Ranking
        </h2>
        <p>
          Use <code className="text-ink">{BASE}</code> as the provider URL. The{" "}
          <a className="text-ink underline underline-offset-4" href={OPEN_RANKING_CAPABILITIES}>
            capability document
          </a>{" "}
          lists the supported endpoints and the default algorithm, <code>nostrmash-trust-v1</code>.
        </p>
        <ul className="space-y-2">
          <li>
            <code className="text-ink">POST /stats/pubkey</code> returns a score for one account in
            the trust index.
          </li>
          <li>
            <code className="text-ink">POST /rank/pubkeys</code> sorts up to 1,000 accounts by
            score. Unknown accounts receive zero in batch results.
          </li>
        </ul>
        <p>
          Send public keys as 64 lowercase hex characters. Higher scores indicate stronger standing
          in the NostrMash trust graph.
        </p>
        <pre className="text-ink-muted overflow-x-auto text-xs leading-6">
          <code>{OPEN_RANKING_EXAMPLE}</code>
        </pre>
        <p>
          Follow <code>Retry-After</code> on HTTP 202, 429, and 503 responses. See the{" "}
          <a
            className="text-ink underline underline-offset-4"
            href="https://github.com/nostrmash/nostrmash/blob/main/docs/api.md#open-ranking-provider"
          >
            provider contract
          </a>{" "}
          for request and response details.
        </p>
      </section>
    </article>
  );
}
