import { useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Pill } from "@/components/ui/pill";
import { primaryRoles } from "@/lib/relays/manager/account-state";
import { indexedRelaySource } from "@/lib/relays/manager/apply";
import type { RelayDraft } from "@/lib/relays/manager/draft";
import type { RelayConfig } from "@/lib/api/schemas/relay-manager";
import {
  clearHistory,
  parseHistory,
  readHistory,
  subscribeHistory,
  type HistoryEntry,
} from "@/lib/relays/manager/history";
import { normalizeRelayEndpoint, secureSocketUrl } from "@/lib/relays/manager/identity";
import {
  configurationListLabel,
  dateLabel,
  roleLabel,
  roleRelaysFromTags,
  words,
} from "@/lib/relays/manager/presentation";
import { wasTransmitted } from "@/lib/relays/manager/protocol";
import { RelayMemberships } from "./relay-memberships";
import { hasPublicationConflict, type Published } from "./use-relay-workflow";

const outcomes = {
  accepted: "Accepted",
  rejected: "Rejected",
  authentication_required: "Authentication required",
  authentication_rejected: "Authentication rejected",
  access_restricted: "Payment or access restricted",
  timeout: "Timed out",
  connection_failure: "Connection failed",
  unknown: "Outcome unknown",
  not_sent: "Signed · not sent",
};

function supersededInConfig(event: Published["event"], config: RelayConfig | undefined) {
  if (!config) return false;
  const source = indexedRelaySource(config, event.kind);
  return Boolean(
    (source.status !== "deleted" &&
      source.id &&
      source.id !== event.id &&
      source.createdAt &&
      (source.createdAt > event.created_at ||
        (source.createdAt === event.created_at && source.id < event.id))) ||
    (source.deletion?.coordinate_deleted_at &&
      source.deletion.coordinate_deleted_at >= event.created_at) ||
    source.deletion?.target_event_id === event.id
  );
}

export function PublicationResults({
  entries,
  config,
  observedConfig,
  canRetry,
  additional,
  busy,
  retry,
  addDestination,
  verify,
}: {
  entries: Published[];
  config: RelayConfig;
  observedConfig?: RelayConfig;
  canRetry: boolean;
  additional?: Record<string, string[]>;
  busy: boolean;
  retry: () => void;
  addDestination?: (id: string, url: string) => void;
  verify: () => void;
}) {
  const hasReceipts = entries.some((entry) => entry.receipts.some(wasTransmitted));
  const hasFailures = entries.some((entry) =>
    entry.receipts.some((receipt) => receipt.outcome !== "accepted")
  );
  const isSuperseded = (entry: Published) =>
    hasPublicationConflict(entry) ||
    supersededInConfig(entry.event, config) ||
    supersededInConfig(entry.event, observedConfig);
  const conflict = entries.some(isSuperseded);
  const confirmed = entries.filter(
    (entry) =>
      entry.receipts.some(wasTransmitted) &&
      (entry.verification?.exact_retrieved_count ||
        entry.exactRelays?.length ||
        entry.receipts.some(({ outcome }) => outcome === "accepted"))
  );
  return (
    <div className="space-y-4">
      <p className="text-ink text-xl font-semibold" aria-live="polite">
        {conflict
          ? "A conflicting version was found."
          : !confirmed.length
            ? "No relay has confirmed a configuration change."
            : confirmed.length < entries.length
              ? `Partial publication. ${confirmed.length} of ${entries.length} lists were accepted or read back.`
              : hasFailures
                ? "Publication is partial. Some destinations have not accepted the update."
                : confirmed.length === entries.length
                  ? "Your relay configuration has been published."
                  : `${confirmed.length} of ${entries.length} lists were accepted or read back.`}
      </p>
      <p className="text-ink-muted text-sm">
        {conflict
          ? "Review the latest account configuration before sending another update."
          : !hasReceipts
            ? "Your signer approved the changes. There is no record of a relay receiving them."
            : "Relay acceptance, read-back and the NostrMash index can update at different times."}
      </p>
      {entries.map((entry) => {
        const { event, receipts, verification, verificationError } = entry;
        const exactCount = Math.max(
          verification?.exact_retrieved_count ?? 0,
          entry.exactRelays?.length ?? 0
        );
        const destinations = conflict ? [] : (additional?.[event.id] ?? []);
        const source = config.sources.find((item) => item.kind === event.kind && !item.d_tag);
        const indexed =
          source?.canonical_event_id === event.id ||
          config.account.roles.some((role) => role.event_id === event.id);
        const accepted = receipts.filter((receipt) => receipt.outcome === "accepted").length;
        const sent = receipts.filter(wasTransmitted).length;
        const superseded = isSuperseded(entry);
        const outcome = superseded
          ? "Conflicting or deleted version"
          : !sent
            ? "Signed · no transmission recorded"
            : indexed
              ? "NostrMash index updated"
              : exactCount
                ? "Exact event found · index update pending"
                : accepted
                  ? "Accepted · index update pending"
                  : receipts.some(({ outcome }) =>
                        ["unknown", "timeout", "connection_failure"].includes(outcome)
                      )
                    ? "Publication outcome unknown"
                    : "Publication rejected";
        return (
          <article key={event.id} className="border-edge space-y-3 rounded-2xl border p-4">
            <h4 className="text-ink font-semibold">{configurationListLabel(event.kind)}</h4>
            <div className="flex flex-wrap gap-2">
              <Pill>{outcome}</Pill>
              <Pill>
                {accepted} of {receipts.length} relays accepted
              </Pill>
            </div>
            {superseded && indexed ? (
              <p className="text-ink-muted text-xs">The index still shows this copy.</p>
            ) : null}
            <Disclosure title="Publication acknowledgements">
              <p className="text-ink-muted mb-2 font-mono text-xs break-all">{event.id}</p>
              {receipts.length ? (
                <ul className="space-y-2 text-sm">
                  {receipts.map((receipt) => (
                    <li className="break-all" key={receipt.url}>
                      {receipt.url} · <strong>{outcomes[receipt.outcome]}</strong>
                      {receipt.reason ? (
                        <p className="text-ink-muted mt-1 text-xs">{receipt.reason}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-ink-muted text-sm">Waiting for relay acknowledgements.</p>
              )}
            </Disclosure>
            {verification ? (
              <div className="space-y-2 text-sm">
                <p className="font-semibold">
                  {superseded
                    ? "Conflicting relay versions observed"
                    : verification.sample_verified
                      ? "Sample verified"
                      : "Sample verification incomplete"}
                </p>
                <p className="text-ink-muted">
                  {exactCount} exact {exactCount === 1 ? "retrieval" : "retrievals"} ·{" "}
                  {verification.latest_agreement_count} agreed on the latest version across{" "}
                  {verification.relays?.length ?? 0} sampled relays.
                </p>
                <Disclosure
                  title="Sampled relay checks"
                  description="Each relay is checked for the exact event and the latest replaceable version."
                >
                  <ul className="space-y-2">
                    {verification.relays?.map((row) => (
                      <li className="break-all" key={row.relay_url}>
                        {row.relay_url} · {words(row.outcome)} ·{" "}
                        {row.retrieved ||
                        entry.exactRelays?.includes(secureSocketUrl(row.relay_url) ?? "")
                          ? "Exact event found"
                          : "Exact retrieval unconfirmed"}{" "}
                        ·{" "}
                        {row.latest_agrees
                          ? "Latest version agrees"
                          : "Latest agreement unconfirmed"}
                        {row.outcome === "conflict" && row.latest_id ? (
                          <p className="font-mono text-xs">Conflicting ID {row.latest_id}</p>
                        ) : null}
                        {row.error && row.error !== row.outcome ? (
                          <p className="text-ink-muted text-xs">{words(row.error)}</p>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                </Disclosure>
              </div>
            ) : null}
            {!verification && exactCount ? (
              <p className="text-ink-muted text-sm">
                The browser retrieved the signed event from {exactCount}{" "}
                {exactCount === 1 ? "relay" : "relays"}. Latest-version agreement remains
                unconfirmed.
              </p>
            ) : null}
            {verificationError ? (
              <p role="status" className="text-ink-muted text-sm">
                Sample verification unavailable. {verificationError} Relay acknowledgements are
                still shown above.
              </p>
            ) : null}
            {addDestination && destinations.length ? (
              <Disclosure
                title="Publish to another outbox relay"
                description="Choose an eligible relay for this same signed event"
              >
                <form
                  className="space-y-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const url = new FormData(event.currentTarget).get("relay");
                    if (typeof url === "string" && destinations.includes(url))
                      addDestination(entry.event.id, url);
                  }}
                >
                  <label className="text-ink-soft block space-y-1 text-sm">
                    <span>Additional publication relay</span>
                    <select
                      name="relay"
                      required
                      disabled={busy}
                      defaultValue=""
                      className="border-edge-strong bg-surface-sunken text-ink min-h-11 w-full rounded-xl border px-3 py-2"
                    >
                      <option value="" disabled>
                        Choose a relay
                      </option>
                      {destinations.map((url) => (
                        <option key={url} value={url}>
                          {url}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p className="text-ink-muted text-xs">
                    The same signed event will be sent to this relay after a fresh source check.
                  </p>
                  <Button size="sm" type="submit" disabled={busy}>
                    Publish signed event to selected relay
                  </Button>
                </form>
              </Disclosure>
            ) : null}
          </article>
        );
      })}
      <Disclosure
        title="Relay addresses in the signed lists"
        description="Compare these with the acceptance and verification shown above"
      >
        <RelayMemberships
          value={
            Object.fromEntries(
              primaryRoles.map((role) => {
                const kind = role === "dm_inbox" ? 10050 : role === "search" ? 10007 : 10002;
                const entry = entries.find(({ event }) => event.kind === kind);
                return [
                  role,
                  entry
                    ? [
                        ...new Set(
                          roleRelaysFromTags(role, kind, entry.event.tags).map(
                            (url) => normalizeRelayEndpoint(url) ?? url
                          )
                        ),
                      ]
                    : [],
                ];
              })
            ) as RelayDraft
          }
          label="Relay memberships in these signed lists"
        />
      </Disclosure>
      <div className="flex flex-wrap gap-2">
        {canRetry && hasFailures && !conflict ? (
          <Button variant="secondary" disabled={busy} onClick={retry}>
            Retry unaccepted relays
          </Button>
        ) : null}
        {hasReceipts ? (
          <Button variant="secondary" disabled={busy} onClick={verify}>
            Verify sample again
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function PublicationHistory({
  pubkey,
  busy,
  recheck,
  restore,
}: {
  pubkey: string;
  busy: boolean;
  recheck: (entry: HistoryEntry) => void;
  restore?: (entry: HistoryEntry) => void;
}) {
  const saved = useSyncExternalStore(
    subscribeHistory,
    () => readHistory(pubkey),
    () => ""
  );
  const entries = parseHistory(saved);
  if (!entries.length) return null;
  return (
    <Disclosure
      title="Publication history"
      description="Public receipts saved for this account. Rechecking only reads relays."
    >
      <ul className="divide-edge divide-y">
        {entries.map((entry) => (
          <li key={entry.id} className="flex flex-wrap items-start justify-between gap-2 py-3">
            <div className="min-w-0">
              <p className="font-semibold">{configurationListLabel(entry.kind)}</p>
              <p className="text-ink-muted text-xs capitalize">
                {entry.operation} · {dateLabel(entry.created_at)}
              </p>
              <p className="text-ink-muted text-xs">
                {entry.receipts.filter(({ outcome }) => outcome === "accepted").length} of{" "}
                {entry.receipts.length} accepted
                {entry.exactRelays?.length
                  ? ` · Exact event found on ${entry.exactRelays.length}`
                  : ""}
                {entry.verification ? ` · Sample ${entry.verification}` : ""}
              </p>
              <p className="text-ink-muted font-mono text-xs break-all">{entry.id}</p>
              {entry.receipts.length ? (
                <Disclosure title="Saved relay outcomes" className="mt-2">
                  {entry.sampled ? (
                    <p className="text-ink-muted mb-2 text-xs">
                      Read-back checked {dateLabel(entry.sampled.at / 1000)}
                    </p>
                  ) : null}
                  <ul className="space-y-1 text-xs">
                    {entry.receipts.map((receipt) => {
                      const { url, outcome, reason } = receipt;
                      const result = entry.sampled?.relays.find(
                        ({ relay_url }) => relay_url === url
                      );
                      const retrieved = result?.retrieved || entry.exactRelays?.includes(url);
                      return (
                        <li key={url} className="break-all">
                          <p>
                            {url} · {outcomes[outcome]}
                            {reason ? ` · ${reason}` : ""}
                          </p>
                          {wasTransmitted(receipt) ? (
                            <p className="text-ink-muted">
                              {retrieved ? "Exact event found" : "Exact retrieval unconfirmed"} ·{" "}
                              {result?.outcome === "conflict"
                                ? "Different latest version"
                                : result?.latest_agrees
                                  ? "Latest version agrees"
                                  : "Latest agreement unconfirmed"}
                            </p>
                          ) : null}
                          {result?.outcome === "conflict" && result.latest_id ? (
                            <p className="text-ink-muted font-mono">{result.latest_id}</p>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </Disclosure>
              ) : null}
              {entry.previous && entry.receipts.some(wasTransmitted) ? (
                <Disclosure
                  title="Previous relay list"
                  description={dateLabel(entry.previous.created_at)}
                  className="mt-2"
                >
                  <dl className="space-y-2 text-xs">
                    {Object.entries(entry.previous.relays).map(([role, urls]) => (
                      <div key={role}>
                        <dt className="font-medium">{roleLabel(role)}</dt>
                        <dd className="text-ink-muted break-all">
                          {urls.length ? urls.join(", ") : "Empty"}
                        </dd>
                      </div>
                    ))}
                  </dl>
                  {restore ? (
                    <Button
                      className="mt-3"
                      size="sm"
                      variant="secondary"
                      disabled={busy}
                      onClick={() => restore(entry)}
                    >
                      Review previous relay list
                    </Button>
                  ) : null}
                </Disclosure>
              ) : null}
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy || !entry.receipts.some(wasTransmitted)}
              onClick={() => recheck(entry)}
            >
              Recheck event
            </Button>
          </li>
        ))}
      </ul>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => clearHistory(pubkey)}>
        Clear publication history
      </Button>
    </Disclosure>
  );
}
