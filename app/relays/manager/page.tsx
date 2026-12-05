import type { Metadata } from "next";
import { Suspense } from "react";

import { NetworkNav } from "@/components/explorer/network-nav";
import { PageHero } from "@/components/explorer/page-hero";
import { ManagerSkeleton, RelayManager } from "@/components/relays/manager/relay-manager";
import { applicationContract } from "@/lib/api/schemas/relay-manager";

export const metadata: Metadata = {
  title: "Relay Manager",
  description:
    "Inspect a Nostr account’s relay configuration and review role-specific relay recommendations.",
  alternates: { canonical: "/relays/manager" },
};

export default function RelayManagerPage() {
  return (
    <article
      className="mx-auto w-full max-w-[48rem] min-w-0 space-y-4 sm:space-y-5"
      data-relay-manager-contract={applicationContract}
    >
      <PageHero title="Relay Manager" compact />
      <NetworkNav active="manager" />
      <Suspense fallback={<ManagerSkeleton label="Loading Relay Manager…" />}>
        <RelayManager />
      </Suspense>
    </article>
  );
}
