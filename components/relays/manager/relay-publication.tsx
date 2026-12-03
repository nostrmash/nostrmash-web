import { useSyncExternalStore, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import type { RelayConfig } from "@/lib/api/schemas/relay-manager";
import {
  clearHistory,
  parseHistory,
  readHistory,
  subscribeHistory,
  type HistoryEntry,
} from "@/lib/relays/manager/history";
import { indexedRelaySource } from "@/lib/relays/manager/apply";
import { configurationListLabel, dateLabel, roleLabel } from "@/lib/relays/manager/presentation";
import { listName } from "@/lib/relays/manager/setup";
import { wasTransmitted } from "@/lib/relays/manager/protocol";
import { actionWidth, setupHeading, SetupStatus, TechnicalDetails } from "./relay-setup-views";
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

export function PublicationResults({
  entries,
  config,
  canRetry,
  additional,
  busy,
  retry,
  addDestination,
  verify,
  close,
  feedback,
}: {
  entries: Published[];
  config: RelayConfig;
  canRetry: boolean;
  additional?: Record<string, string[]>;
  retryBlocked?: boolean;
  busy: boolean;
  retry: () => void;
  addDestination?: (id: string, url: string) => void;
  verify: () => void;
  close: () => void;
  feedback?: ReactNode;
}) {
  const hasReceipts = entries.some(({ receipts }) => receipts.some(wasTransmitted));
  const pending = entries.some(({ receipts }) =>
    receipts.some(({ outcome }) => outcome !== "accepted")
  );
  const conflict = entries.some(hasPublicationConflict);
  const retryPending = canRetry && pending && !conflict;
  const acceptedOrFound = entries.filter(
    ({ receipts, verification, exactRelays }) =>
      receipts.some(({ outcome }) => outcome === "accepted") ||
      verification?.exact_retrieved_count ||
      exactRelays?.length
  ).length;
  const incomplete = entries.some(({ verification }) => !verification?.sample_verified);
  const heading = busy
    ? "Checking and publishing your changes"
    : conflict
      ? "A different list version was found"
      : pending && acceptedOrFound
        ? "Some relays still need the update"
        : pending
          ? "Publication couldn’t be confirmed"
          : "Your updates reached the relays";
  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="space-y-2" role="status">
        <h2 className={setupHeading}>{heading}</h2>
        <p className="text-ink-muted text-sm leading-6">
          {busy
            ? "You can follow each list’s progress here."
            : conflict
              ? "Review the current account before sending this update again."
              : retryPending
                ? "Retry pending relays with the same signed update. Your signer won’t need to sign it again."
                : pending
                  ? "See what each relay reported. Review the current account before preparing a new update."
                  : incomplete
                    ? "The destinations accepted the updates. Some read-back checks are still unconfirmed."
                    : "The destinations accepted the updates and the sampled relays agreed on the latest versions."}
        </p>
      </div>
      {entries.map((entry) => {
        const { event, receipts, verification } = entry;
        const accepted = receipts.filter(({ outcome }) => outcome === "accepted").length;
        const declined =
          receipts.length > 0 &&
          receipts.every(({ outcome }) =>
            ["rejected", "access_restricted", "authentication_rejected"].includes(outcome)
          );
        const exact = Math.max(
          verification?.exact_retrieved_count ?? 0,
          entry.exactRelays?.length ?? 0
        );
        const indexed = indexedRelaySource(config, event.kind).id === event.id;
        const superseded = hasPublicationConflict(entry);
        return (
          <article key={event.id} className="border-edge space-y-3 rounded-xl border p-3 sm:p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-ink font-semibold">{listName(event.kind)}</h3>
              <SetupStatus
                tone={
                  superseded
                    ? "danger"
                    : accepted === receipts.length && accepted
                      ? "success"
                      : pending && (accepted || declined)
                        ? "warning"
                        : "neutral"
                }
              >
                {superseded
                  ? "Version conflict"
                  : accepted
                    ? `${accepted} of ${receipts.length} accepted`
                    : declined
                      ? `0 of ${receipts.length} accepted · declined`
                      : receipts.some(wasTransmitted)
                        ? "Acceptance unconfirmed"
                        : busy
                          ? "Sending pending"
                          : "Signed · not sent"}
              </SetupStatus>
            </div>
            <dl className="grid gap-x-4 gap-y-2 text-xs sm:grid-cols-3">
              <div>
                <dt className="text-ink-muted">Exact signed update</dt>
                <dd className="text-ink-soft mt-0.5">
                  {exact
                    ? `Found on ${exact} ${exact === 1 ? "relay" : "relays"}`
                    : "Retrieval unconfirmed"}
                </dd>
              </div>
              <div>
                <dt className="text-ink-muted">Latest version</dt>
                <dd className="text-ink-soft mt-0.5">
                  {superseded
                    ? "Conflict detected"
                    : verification?.sample_verified
                      ? "Sample agreed"
                      : verification?.latest_agreement_count
                        ? `${verification.latest_agreement_count} agreed · sample incomplete`
                        : "Agreement unconfirmed"}
                </dd>
              </div>
              <div>
                <dt className="text-ink-muted">NostrMash index</dt>
                <dd className="text-ink-soft mt-0.5">
                  {indexed
                    ? superseded
                      ? "Index shows this older copy"
                      : "Shows this update"
                    : "Update unconfirmed"}
                </dd>
              </div>
            </dl>
          </article>
        );
      })}
      {feedback}
      <div className="flex flex-wrap gap-2">
        {retryPending ? (
          <Button className={actionWidth} disabled={busy} onClick={retry}>
            Retry pending relays
          </Button>
        ) : !busy && incomplete && hasReceipts && !conflict && !pending ? (
          <Button className={actionWidth} onClick={verify}>
            Check publication again
          </Button>
        ) : !busy ? (
          <Button className={actionWidth} onClick={close}>
            {pending || conflict ? "Refresh and review setup" : "Back to setup overview"}
          </Button>
        ) : null}
        {retryPending && hasReceipts ? (
          <Button variant="ghost" disabled={busy} onClick={verify}>
            Check publication again
          </Button>
        ) : null}
        {retryPending || (!pending && incomplete && hasReceipts && !conflict) ? (
          <Button variant="ghost" disabled={busy} onClick={close}>
            Back to setup overview
          </Button>
        ) : null}
      </div>
      <TechnicalDetails>
        <div className="space-y-5">
          {entries.map(
            ({ event, receipts, verification, verificationError, exactRelays, sampled }) => {
              const destinations = additional?.[event.id] ?? [];
              return (
                <div key={event.id} className="space-y-2 text-sm">
                  <p className="font-semibold">{listName(event.kind)}</p>
                  <p className="text-ink-muted font-mono text-xs break-all">{event.id}</p>
                  {sampled ? (
                    <p className="text-ink-muted text-xs">
                      Read-back checked {dateLabel(sampled.at / 1000)}
                    </p>
                  ) : null}
                  <ul className="space-y-2 text-xs">
                    {receipts.map(({ url, outcome, reason }) => {
                      const row =
                        verification?.relays?.find(({ relay_url }) => relay_url === url) ??
                        sampled?.relays.find(({ relay_url }) => relay_url === url);
                      return (
                        <li key={url} className="break-all">
                          <p>
                            {url} · {outcomes[outcome]}
                            {reason ? ` · ${reason}` : ""}
                          </p>
                          {row || exactRelays?.includes(url) ? (
                            <p className="text-ink-muted">
                              {row?.retrieved || exactRelays?.includes(url)
                                ? "Exact event found"
                                : "Exact retrieval unconfirmed"}{" "}
                              ·{" "}
                              {row?.outcome === "conflict"
                                ? "Different latest version"
                                : row?.latest_agrees
                                  ? "Latest version agrees"
                                  : "Latest agreement unconfirmed"}
                            </p>
                          ) : null}
                          {row?.outcome === "conflict" && row.latest_id ? (
                            <p className="font-mono">Conflicting ID {row.latest_id}</p>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                  <pre className="bg-surface-sunken text-ink-soft rounded-lg p-3 text-xs leading-5 break-all whitespace-pre-wrap">
                    {JSON.stringify(event, null, 2)}
                  </pre>
                  {verificationError ? (
                    <p className="text-ink-muted text-xs">{verificationError}</p>
                  ) : null}
                  {addDestination && destinations.length ? (
                    <form
                      className="space-y-2"
                      onSubmit={(submit) => {
                        submit.preventDefault();
                        const url = new FormData(submit.currentTarget).get("relay");
                        if (typeof url === "string" && destinations.includes(url))
                          addDestination(event.id, url);
                      }}
                    >
                      <label className="text-ink-soft block space-y-1">
                        <span>Additional publication relay</span>
                        <select
                          name="relay"
                          required
                          disabled={busy}
                          defaultValue=""
                          className="border-edge-strong bg-surface-sunken text-ink min-h-11 w-full rounded-lg border px-3 py-2"
                        >
                          <option value="" disabled>
                            Choose an eligible outbox relay
                          </option>
                          {destinations.map((url) => (
                            <option key={url} value={url}>
                              {url}
                            </option>
                          ))}
                        </select>
                      </label>
                      <Button size="sm" variant="secondary" type="submit" disabled={busy}>
                        Publish same signed update to this relay
                      </Button>
                    </form>
                  ) : null}
                </div>
              );
            }
          )}
        </div>
      </TechnicalDetails>
    </div>
  );
}

export function PublicationHistory({
  pubkey,
  busy,
  recheck,
  restore,
  inline = false,
}: {
  pubkey: string;
  busy: boolean;
  recheck: (entry: HistoryEntry) => void;
  restore?: (entry: HistoryEntry) => void;
  inline?: boolean;
}) {
  const saved = useSyncExternalStore(
    subscribeHistory,
    () => readHistory(pubkey),
    () => ""
  );
  const entries = parseHistory(saved);
  if (!entries.length)
    return inline ? <p className="text-ink-muted text-sm">No receipts saved yet.</p> : null;
  const content = (
    <>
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
    </>
  );
  return inline ? content : <Disclosure title="Publication history">{content}</Disclosure>;
}
