import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { managerFixture, sourceEvent } from "../../../e2e/relay-manager-fixture.mjs";
import { configurationSchema, verificationSchema } from "@/lib/api/schemas/relay-manager";
import { PublicationResults } from "./relay-publication";
import type { Published } from "./use-relay-workflow";

async function publication(entry: Published) {
  const snapshot = configurationSchema.parse(
    await managerFixture(
      new URL(`https://test.example/api/v1/profiles/${sourceEvent.pubkey}/relay-config`),
      async () => ({})
    )
  );
  render(
    <PublicationResults
      entries={[entry]}
      config={{ ...snapshot, sources: snapshot.sources ?? [] }}
      canRetry
      busy={false}
      retry={vi.fn()}
      verify={vi.fn()}
      close={vi.fn()}
    />
  );
}

describe("publication outcome priority", () => {
  it("reports a sampled conflict even when the index and acknowledgements contain the older event", async () => {
    await publication({
      event: sourceEvent,
      operation: "replacement",
      receipts: [{ url: "wss://nos.lol", outcome: "accepted" }],
      verification: verificationSchema.parse({
        signature_valid: true,
        event_id: sourceEvent.id,
        note: "The sampled relay returned a newer version.",
        retrieved_count: 1,
        exact_retrieved_count: 1,
        latest_agreement_count: 0,
        latest_agreement: false,
        partial: true,
        sample_verified: false,
        sample_agreement: false,
        reason: "conflict",
        relays: [],
      }),
    });
    expect(screen.getByText("Conflicting or deleted version")).toBeVisible();
    expect(screen.getByText("The index still shows this copy.")).toBeVisible();
    expect(
      screen.getByText(
        "1 exact retrievals · 0 agreed on the latest version across 0 sampled relays."
      )
    ).toBeVisible();
    expect(screen.queryByText("NostrMash index updated")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Retry unaccepted relays" })
    ).not.toBeInTheDocument();
  });

  it("keeps a never-sent event visibly unpublished even when an indexed copy exists", async () => {
    await publication({
      event: sourceEvent,
      operation: "replacement",
      receipts: [
        { url: "wss://nos.lol", outcome: "not_sent" },
        { url: "wss://relay.damus.io", outcome: "connection_failure", transmitted: false },
      ],
    });
    expect(screen.getByText("Signed · no transmission recorded")).toBeVisible();
    expect(screen.getByText("No relay has confirmed a configuration change.")).toBeVisible();
    expect(screen.queryByText("NostrMash index updated")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Verify sample again" })).not.toBeInTheDocument();
  });

  it("reports partial publication when some destinations failed", async () => {
    await publication({
      event: sourceEvent,
      operation: "replacement",
      receipts: [
        { url: "wss://nos.lol", outcome: "accepted" },
        { url: "wss://relay.damus.io", outcome: "rejected" },
      ],
    });
    expect(
      screen.getByText("Publication is partial. Some destinations have not accepted the update.")
    ).toBeVisible();
    expect(screen.getByText("1 of 2 relays accepted")).toBeVisible();
  });
});
