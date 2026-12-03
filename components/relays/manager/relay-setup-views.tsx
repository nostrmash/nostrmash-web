import type { ReactNode } from "react";

import { Disclosure } from "@/components/ui/disclosure";
import type { ProposedRelayEvent, RelayConfig, RelayPlan } from "@/lib/api/schemas/relay-manager";
import {
  indexedRelaySource,
  type relayTargets,
  proposalEvents,
  type ReceiptSource,
  type SourceEvidence,
} from "@/lib/relays/manager/apply";
import { dateLabel, roleLabel, share, words } from "@/lib/relays/manager/presentation";
import { listName, membershipChanges, setupAreas } from "@/lib/relays/manager/setup";

import type { Proposal } from "./use-relay-workflow";

export const setupPanel = "min-w-0 rounded-2xl border border-edge bg-surface/65 p-4 sm:p-7";
export const setupHeading =
  "scroll-mt-24 text-ink-strong text-[1.65rem] font-semibold leading-tight tracking-tight sm:text-[2rem]";
export const actionWidth = "w-full sm:w-auto";

const tones = {
  neutral: "bg-surface-raised text-ink-muted",
  success: "bg-success-soft text-success-ink",
  warning: "bg-warning-soft text-warning-ink",
  danger: "bg-danger-soft text-danger-ink",
};

export function SetupStatus({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: keyof typeof tones;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[0.72rem] leading-4 font-medium sm:text-xs ${tones[tone]}`}
    >
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
      {children}
    </span>
  );
}

export function TechnicalDetails({ children }: { children: ReactNode }) {
  return (
    <Disclosure
      title="Technical details"
      className="motion-reduce:[&_summary_span]:transition-none"
    >
      {children}
    </Disclosure>
  );
}

export function Addresses({
  urls,
  empty = "No relay addresses",
}: {
  urls: string[];
  empty?: string;
}) {
  return urls.length ? (
    <ul className="space-y-1">
      {urls.map((url) => (
        <li key={url} className="text-ink-soft font-mono text-xs leading-5 break-all sm:text-sm">
          {url}
        </li>
      ))}
    </ul>
  ) : (
    <p className="text-ink-muted text-xs">{empty}</p>
  );
}

export function SourceDetails({
  config,
  evidence,
  checkedAt,
  receipts,
  indexAvailable,
}: {
  config: RelayConfig;
  evidence?: SourceEvidence;
  checkedAt?: number;
  receipts: ReceiptSource[];
  indexAvailable: boolean;
}) {
  return (
    <div className="space-y-3 text-sm">
      <p className="text-ink-muted">
        {checkedAt ? `Signed lists checked ${dateLabel(checkedAt / 1000)}. ` : ""}
        {evidence
          ? `${evidence.completeHosts} relay hosts completed the source and deletion queries. `
          : ""}
        Other relays may have additional copies.
      </p>
      <p className="text-ink-muted">
        {indexAvailable
          ? `NostrMash index snapshot ${dateLabel(config.generated_at)}.`
          : "The NostrMash index is unavailable."}
      </p>
      <dl className="divide-edge divide-y">
        {setupAreas.map(({ kind, label }) => {
          const indexed = indexedRelaySource(config, kind);
          const event = evidence?.sources.find((entry) => entry.kind === kind);
          const receipt = receipts.find((entry) => entry.kind === kind);
          return (
            <div key={kind} className="space-y-1 py-2">
              <dt className="font-medium">{label}</dt>
              <dd className="text-ink-muted text-xs break-all">
                {event
                  ? `Signed sample · ${dateLabel(event.created_at)} · ${event.id}`
                  : "Signed sample · no current event established"}
              </dd>
              <dd className="text-ink-muted text-xs break-all">
                Index · {indexed.id ?? indexed.status}
              </dd>
              {receipt ? (
                <dd className="text-ink-muted text-xs break-all">
                  Saved publication · {dateLabel(receipt.createdAt)} · {receipt.id}
                </dd>
              ) : null}
              {evidence?.unresolvedKinds?.has(kind) ? (
                <dd className="text-ink-muted text-xs">
                  The sample could not reconcile these sources.
                </dd>
              ) : null}
            </div>
          );
        })}
      </dl>
    </div>
  );
}

export function ProposalEvidence({
  plan,
  kind,
  previous,
}: {
  plan: RelayPlan;
  kind?: number;
  previous?: RelayPlan;
}) {
  const events = proposalEvents(plan).filter((event) => kind === undefined || event.kind === kind);
  const roles =
    kind === undefined ? undefined : setupAreas.find((area) => area.kind === kind)?.roles;
  return (
    <div className="space-y-4 text-sm">
      {plan.roles
        .filter(({ role }) => !roles || roles.includes(role))
        .map(({ role, recommendations, selection, ranking }) => (
          <div key={role} className="space-y-1">
            <p className="font-medium">{roleLabel(role)}</p>
            <p className="text-ink-muted text-xs">{selection.coverage_definition}</p>
            <p className="text-ink-muted text-xs">
              Estimated declared coverage {Math.round(selection.current_coverage * 100)}% →{" "}
              {Math.round(selection.proposed_coverage * 100)}%.
            </p>
            {recommendations
              ?.filter(({ action }) => action !== "retain")
              .map((item, index) => (
                <p key={index} className="text-ink-muted text-xs break-words">
                  {item.text} {item.limitations?.join(" ")}
                </p>
              ))}
            {ranking
              ?.filter(
                (relay) => relay.current || selection.selected?.some(({ url }) => url === relay.url)
              )
              .map((relay) => (
                <div key={relay.url} className="border-edge space-y-1 border-t pt-2 text-xs">
                  <p className="font-mono break-all">{relay.url}</p>
                  <p className="text-ink-muted">
                    {relay.score == null ? "Score unavailable" : `Score ${share(relay.score)}`} ·{" "}
                    {relay.confidence_label} model confidence
                  </p>
                  {Object.entries(relay.capabilities ?? {}).map(([capability, observation]) => (
                    <p key={capability} className="text-ink-muted break-words">
                      {words(capability)} · {words(observation.status)} ·{" "}
                      {words(observation.source)}
                      {observation.observed_at ? ` · ${dateLabel(observation.observed_at)}` : ""}
                    </p>
                  ))}
                </div>
              ))}
          </div>
        ))}
      {events.map((event) => (
        <div key={event.kind} className="space-y-1">
          <p className="font-medium">{listName(event.kind)} · complete event content</p>
          <p className="text-ink-muted text-xs break-all">
            Kind {event.kind}
            {event.based_on_event_id ? ` · previous ID ${event.based_on_event_id}` : ""}
          </p>
          <pre className="bg-surface-sunken text-ink-soft rounded-lg p-3 text-xs leading-5 break-all whitespace-pre-wrap">
            {JSON.stringify(
              { kind: event.kind, pubkey: event.pubkey, tags: event.tags, content: event.content },
              null,
              2
            )}
          </pre>
        </div>
      ))}
      {previous
        ? proposalEvents(previous)
            .filter((event) => {
              const updated = events.find(({ kind }) => kind === event.kind);
              return (
                !updated ||
                JSON.stringify([event.tags, event.content]) !==
                  JSON.stringify([updated.tags, updated.content])
              );
            })
            .map((event) => (
              <div key={event.kind} className="space-y-1">
                <p className="font-medium">
                  Earlier reviewed {listName(event.kind).toLowerCase()} content
                </p>
                <pre className="bg-surface-sunken text-ink-soft rounded-lg p-3 text-xs leading-5 break-all whitespace-pre-wrap">
                  {JSON.stringify(
                    {
                      kind: event.kind,
                      pubkey: event.pubkey,
                      tags: event.tags,
                      content: event.content,
                    },
                    null,
                    2
                  )}
                </pre>
              </div>
            ))
        : null}
    </div>
  );
}

export function ChangeAddresses({
  event,
  config,
  evidence,
  plan,
  compare = false,
}: {
  event: ProposedRelayEvent;
  config: RelayConfig;
  evidence?: SourceEvidence;
  plan?: RelayPlan;
  compare?: boolean;
}) {
  const rows = membershipChanges(event, config, evidence);
  const changed = rows.filter(({ added, removed }) => added.length || removed.length);
  return (
    <div className="space-y-3">
      {compare || changed.length ? (
        (compare ? rows : changed).map((row) => (
          <div key={row.role} className="space-y-2">
            {rows.length > 1 ? (
              <p className="text-ink-soft text-sm font-medium">{row.label}</p>
            ) : null}
            <div
              className={`grid gap-2 sm:gap-3 ${compare ? "sm:grid-cols-2" : row.added.length && row.removed.length ? "grid-cols-2" : ""}`}
            >
              {compare || row.added.length > 0 ? (
                <div className="border-edge bg-surface-sunken/50 min-w-0 space-y-1 rounded-xl border p-2 sm:p-3">
                  <p className="text-ink-dim text-xs font-medium">{compare ? "Current" : "Add"}</p>
                  <Addresses urls={compare ? row.current : row.added} />
                </div>
              ) : null}
              {compare || row.removed.length > 0 ? (
                <div className="border-edge bg-surface-sunken/50 min-w-0 space-y-1 rounded-xl border p-2 sm:p-3">
                  <p className="text-ink-dim text-xs font-medium">
                    {compare ? "Proposed" : "Remove"}
                  </p>
                  <Addresses urls={compare ? row.proposed : row.removed} />
                </div>
              ) : null}
            </div>
            {compare && row.added.length ? (
              <div>
                <p className="text-ink-dim text-xs font-medium">Add</p>
                <Addresses urls={row.added} />
              </div>
            ) : null}
            {compare && row.removed.length ? (
              <div>
                <p className="text-ink-dim text-xs font-medium">Remove</p>
                <Addresses urls={row.removed} />
              </div>
            ) : null}
            {plan?.roles
              .find(({ role }) => role === row.role)
              ?.recommendations?.filter(
                ({ action, current, suggested }) =>
                  (action === "add" && suggested && row.added.includes(suggested)) ||
                  (action === "remove" && current && row.removed.includes(current)) ||
                  (action === "replace" &&
                    current &&
                    suggested &&
                    row.removed.includes(current) &&
                    row.added.includes(suggested))
              )
              .map(({ action, current, suggested, text, limitations }) => (
                <p
                  key={`${action}:${current ?? ""}:${suggested ?? ""}`}
                  className="text-ink-muted text-xs break-words"
                >
                  <span className="font-mono">{current ?? suggested}</span> {text}{" "}
                  {limitations?.join(" ")}
                </p>
              ))}
          </div>
        ))
      ) : (
        <p className="text-ink-muted text-sm">Relay addresses stay the same.</p>
      )}
    </div>
  );
}

export function ReviewDifference({
  before,
  after,
}: {
  before: { proposal: Proposal; targets: ReturnType<typeof relayTargets> };
  after: { proposal: Proposal; targets: ReturnType<typeof relayTargets> };
}) {
  const earlier = proposalEvents(before.proposal.plan);
  const updated = proposalEvents(after.proposal.plan);
  const difference = (first: string[], second: string[]) =>
    first.filter((item) => !second.includes(item));
  const lines: ReactNode[] = [];
  for (const event of updated) {
    const old = earlier.find(({ kind }) => kind === event.kind);
    const prior = old
      ? membershipChanges(old, before.proposal.config, before.proposal.evidence)
      : [];
    const next = membershipChanges(event, after.proposal.config, after.proposal.evidence);
    if (!old)
      lines.push(<p key={`${event.kind}-new`}>{listName(event.kind)} now requires a signature.</p>);
    for (const row of next) {
      const last = prior.find(({ role }) => role === row.role);
      if (!last) continue;
      const changes = [
        ["Add to reviewed list", difference(row.proposed, last.proposed)],
        ["Remove from reviewed list", difference(last.proposed, row.proposed)],
        ["Newly found in current list", difference(row.current, last.current)],
        ["No longer in current list", difference(last.current, row.current)],
      ] as const;
      for (const [label, urls] of changes)
        if (urls.length)
          lines.push(
            <div key={`${event.kind}-${row.role}-${label}`}>
              <p>
                {listName(event.kind)} · {row.label} · {label}
              </p>
              <Addresses urls={urls} />
            </div>
          );
    }
    if (old && old.change !== event.change)
      lines.push(
        <p key={`${event.kind}-operation`}>
          {listName(event.kind)} changed from {old.change ?? "replacement"} to{" "}
          {event.change ?? "replacement"}.
        </p>
      );
    if (old && old.based_on_event_id !== event.based_on_event_id)
      lines.push(
        <div key={`${event.kind}-source`}>
          <p>{listName(event.kind)} now uses a different signed source.</p>
          <p className="text-ink-muted font-mono text-xs break-all">
            {old.based_on_event_id ?? "No earlier source"} →{" "}
            {event.based_on_event_id ?? "No source"}
          </p>
        </div>
      );
    if (
      old &&
      JSON.stringify([old.tags, old.content]) !== JSON.stringify([event.tags, event.content])
    ) {
      lines.push(
        <p key={`${event.kind}-payload`}>
          The exact signed content for {listName(event.kind)} changed. Compare the earlier content
          in Technical details.
        </p>
      );
    }
  }
  for (const event of earlier)
    if (!updated.some(({ kind }) => kind === event.kind))
      lines.push(
        <p key={`${event.kind}-removed`}>{listName(event.kind)} no longer has a signable change.</p>
      );
  for (const kind of new Set([
    ...Object.keys(before.targets.byKind),
    ...Object.keys(after.targets.byKind),
  ])) {
    const prior = before.targets.byKind[Number(kind)] ?? [];
    const next = after.targets.byKind[Number(kind)] ?? [];
    const added = difference(next, prior);
    const removed = difference(prior, next);
    if (added.length || removed.length)
      lines.push(
        <div key={`${kind}-targets`}>
          <p>{listName(Number(kind))} publication destinations changed.</p>
          {added.length ? (
            <div>
              <p>Added destinations</p>
              <Addresses urls={added} />
            </div>
          ) : null}
          {removed.length ? (
            <div>
              <p>Removed destinations</p>
              <Addresses urls={removed} />
            </div>
          ) : null}
        </div>
      );
  }
  const sourcesAdded = difference(after.targets.sources, before.targets.sources);
  const sourcesRemoved = difference(before.targets.sources, after.targets.sources);
  if (sourcesAdded.length || sourcesRemoved.length)
    lines.push(
      <div key="source-targets">
        {sourcesAdded.length ? (
          <div>
            <p>New source check destinations</p>
            <Addresses urls={sourcesAdded} />
          </div>
        ) : null}
        {sourcesRemoved.length ? (
          <div>
            <p>Removed source check destinations</p>
            <Addresses urls={sourcesRemoved} />
          </div>
        ) : null}
      </div>
    );
  const requirements = (plan: RelayPlan) =>
    [
      ...(plan.proposal.warnings ?? []),
      ...(plan.proposal.blocking_reasons ?? []),
      ...(plan.unsatisfied_constraints ?? []),
      ...(plan.proposal.event_groups ?? []).flatMap((group) => [
        ...(group.blocking_reasons ?? []),
        ...(group.required_actions ?? []).map((action) => ({
          text: `${listName(group.coordinate.kind)} · ${action.replaceAll("_", " ")}`,
        })),
      ]),
    ].map(({ text }) => text);
  const oldRequirements = requirements(before.proposal.plan);
  const nextRequirements = requirements(after.proposal.plan);
  for (const item of difference(nextRequirements, oldRequirements))
    lines.push(<p key={`new-${item}`}>New requirement · {item}</p>);
  for (const item of difference(oldRequirements, nextRequirements))
    lines.push(<p key={`old-${item}`}>Earlier requirement cleared · {item}</p>);
  return lines.length ? (
    <div className="space-y-2">{lines}</div>
  ) : (
    <p>
      The check updated source evidence. The displayed addresses and publication destinations are
      unchanged.
    </p>
  );
}
