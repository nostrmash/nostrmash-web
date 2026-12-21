import type { Metadata } from "next";

import Link from "@/components/app-link";

import { normalizeRelayHost } from "@/components/explorer/stats-utils";
import { EmptyState } from "@/components/explorer/empty-state";
import { PageHero } from "@/components/explorer/page-hero";
import { NetworkNav } from "@/components/explorer/network-nav";
import { RelayRankRow } from "@/components/relays/relay-rank-row";
import { SectionCard } from "@/components/ui/section-card";
import { ErrorPanel } from "@/components/ui/status-panels";
import { getPopularRelays } from "@/lib/api/endpoints";
import { indexMembershipNote } from "@/lib/relays/index-membership";
import { publishedRelayMark, relayRankingDetail, withPublishedNames } from "@/lib/relays/nip11";
import { toUserFacingErrorMessage } from "@/lib/errors/user-message";
import {
  buildContinuationHref,
  readSearchParam,
  toUrlSearchParams,
  type RouteSearchParams,
} from "@/lib/search-params/pagination";
import type { PopularRelayScope } from "@/lib/types/api";

const scopes = [
  ["public", "Public relays"],
  ["public_inbox", "Public inbox"],
  ["public_outbox", "Public outbox"],
  ["dm_inbox", "DM inbox"],
] as const satisfies readonly (readonly [PopularRelayScope, string])[];

const countLabel = "Accounts listing this relay";

export const metadata: Metadata = {
  title: "Popular relays",
  description:
    "The most popular Nostr relays ranked by how many users include them in their relay lists.",
  alternates: { canonical: "/relays/popular" },
};

export default async function PopularRelaysPage({
  searchParams,
}: {
  searchParams: Promise<RouteSearchParams>;
}) {
  const params = await searchParams;
  const requested = readSearchParam(params, "scope");
  const scope = scopes.find(([value]) => value === requested)?.[0] ?? "public";
  let errorMessage = "";
  let data: Awaited<ReturnType<typeof getPopularRelays>> | null = null;

  try {
    data = await getPopularRelays("shortTtl", { limit: 100, scope });
  } catch (error) {
    errorMessage = toUserFacingErrorMessage(error, "Failed to load popular relays.");
  }

  const relays = data?.relays ?? [];
  const total = typeof data?.total === "number" ? data.total : relays.length;
  const leaderUsers = relays.reduce((max, relay) => Math.max(max, relay.distinct_users), 0);
  const hasPublishedNames = relays.some((relay) => publishedRelayMark(relay));
  const listDescription = withPublishedNames(
    relays.length === 0
      ? "Ranked by accounts listing each relay."
      : total === relays.length
        ? `${total.toLocaleString()} relays people list. Bars match the most listed relay.`
        : `${total.toLocaleString()} relays people list. ${relays.length.toLocaleString()} shown. Bars match the most listed relay.`,
    hasPublishedNames,
    "listed"
  );

  return (
    <div className="space-y-8">
      <PageHero
        eyebrow="Relay discovery"
        title="Popular relays"
        subtitle="Relays ranked by how many accounts list them for the selected role."
      />
      <NetworkNav active="relays" />

      <nav aria-label="Relay adoption scope" className="flex flex-wrap gap-2">
        {scopes.map(([value, label]) => {
          const selected = scope === value;
          return (
            <Link
              key={value}
              href={buildContinuationHref(
                "/relays/popular",
                toUrlSearchParams(params),
                "scope",
                value === "public" ? undefined : value
              )}
              aria-current={selected ? "page" : undefined}
              className={`border-edge rounded-full border px-3 py-1.5 text-sm ${selected ? "bg-surface text-ink font-medium" : "text-ink-muted hover:text-ink"}`}
            >
              {label}
            </Link>
          );
        })}
      </nav>

      {errorMessage ? (
        <ErrorPanel message={errorMessage} />
      ) : (
        <SectionCard key={scope} title="Most listed" description={listDescription}>
          {relays.length > 0 ? (
            <ul className="divide-edge/70 divide-y">
              {relays.map((relay, index) => {
                const host = normalizeRelayHost(relay.normalized_url ?? "");
                const published = publishedRelayMark(relay);
                const membership = indexMembershipNote(relay.admission_state, relay.in_registry);
                const detail = relayRankingDetail(host, published?.name, [countLabel, membership]);
                if (!host) {
                  return (
                    <li key={relay.normalized_url} className="py-3">
                      <p className="text-ink text-sm">{published?.name || relay.normalized_url}</p>
                      <p className="text-ink-muted text-sm">
                        {relayRankingDetail(relay.normalized_url, published?.name, [
                          `${countLabel} · ${relay.distinct_users.toLocaleString()}`,
                          membership,
                        ])}
                      </p>
                    </li>
                  );
                }
                return (
                  <RelayRankRow
                    key={relay.normalized_url}
                    host={host}
                    rank={index + 1}
                    value={relay.distinct_users.toLocaleString()}
                    detail={detail}
                    label={published?.name}
                    iconSrc={published?.iconSrc}
                    bar={{
                      value: relay.distinct_users,
                      max: leaderUsers,
                      label: `${published?.name || host} compared with the most listed relay`,
                    }}
                  />
                );
              })}
            </ul>
          ) : (
            <EmptyState
              title="No relays in this view"
              message="No public endpoint meets the listing threshold for this view."
            />
          )}
        </SectionCard>
      )}
    </div>
  );
}
