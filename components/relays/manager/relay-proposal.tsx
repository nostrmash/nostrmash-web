import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Pill } from "@/components/ui/pill";
import type { RelayConfig, RelayPlan, SignedEvent } from "@/lib/api/schemas/relay-manager";
import { proposalEvents } from "@/lib/relays/manager/apply";
import { currentDraft } from "@/lib/relays/manager/draft";
import { primaryRoles } from "@/lib/relays/manager/account-state";
import { normalizeRelayEndpoint } from "@/lib/relays/manager/identity";
import {
  configurationListLabel,
  dateLabel,
  relayReasonText,
  roleLabel,
  roleRelaysFromTags,
  share,
} from "@/lib/relays/manager/presentation";
import type { CandidateAction } from "./relay-candidates";
import { RelayMemberships } from "./relay-memberships";

const relayKinds: Record<string, number> = {
  public_inbox: 10002,
  public_outbox: 10002,
  dm_inbox: 10050,
  search: 10007,
  keypackage: 10051,
  favorite: 10012,
  wiki: 10102,
};

const groupLabels = {
  ready_for_source_check: "Ready for review",
  owner_review_required: "Requires your authorization",
  source_refresh_required: "Latest list needs checking",
  constraints_unsatisfied: "Required preferences could not be met",
  unsafe: "Blocked",
  unchanged: "Unchanged",
};

const evidenceLabels: Record<string, string> = {
  cohort_overlap: "People in your sampled neighborhood declare this relay for this role.",
  connection_failures: "Recent relay read probes failed often.",
  read_observed: "A read subscription completed in a probe.",
  write_retrieved: "A synthetic public event was accepted and read back.",
  write_accepted_not_retrieved: "A synthetic public event was accepted. Retrieval is unconfirmed.",
  read_only_evidence: "The service has read evidence only.",
  excluded: "You excluded this relay for this role.",
  payment_required: "This relay requires paid access.",
  auth_rejected: "The authentication requirement conflicts with your preferences.",
  blocked_by_account: "This relay is on the account’s blocklist.",
};

const probeLabels: Record<string, [string, string][]> = {
  public_inbox: [["read_subscription", "Read subscription"]],
  public_outbox: [
    ["write_accept", "Public event accepted"],
    ["write_retrieve", "Public event read back"],
  ],
  dm_inbox: [
    ["giftwrap_accept", "Gift wrap accepted"],
    ["giftwrap_recipient_retrieval", "Gift wrap read by recipient"],
  ],
  search: [["search", "Search result retrieved"]],
};

export function ProposalComparison({
  plan,
  config,
  sources,
  evidence,
  addCandidate,
  previous,
}: {
  plan: RelayPlan;
  config: RelayConfig;
  sources?: SignedEvent[];
  evidence?: RelayPlan;
  previous?: RelayPlan;
  addCandidate: CandidateAction;
}) {
  const events = proposalEvents(plan);
  const groups = plan.proposal.event_groups ?? [];
  const exact = currentDraft(config);
  for (const role of primaryRoles) {
    const event = events.find(({ kind }) => relayKinds[role] === kind);
    if (event)
      exact[role] = roleRelaysFromTags(role, event.kind, event.tags ?? []).map(
        (url) => normalizeRelayEndpoint(url) ?? url
      );
  }
  const refreshedMemberships = previous
    ? plan.roles.flatMap(({ role, selection }) => {
        const before =
          previous.roles.find((entry) => entry.role === role)?.selection.selected ?? [];
        const after = selection.selected ?? [];
        const added = after.filter(({ url }) => !before.some((entry) => entry.url === url));
        const removed = before.filter(({ url }) => !after.some((entry) => entry.url === url));
        return added.length || removed.length ? [{ role, added, removed }] : [];
      })
    : [];
  const reasons = [
    ...new Map(
      [...(plan.unsatisfied_constraints ?? []), ...(plan.proposal.blocking_reasons ?? [])].map(
        (reason) => [`${reason.code}:${reason.text}`, reason]
      )
    ).values(),
  ];
  const ungroupedLists = [
    ...new Set(
      plan.roles.flatMap(({ role }) => {
        const kind = relayKinds[role];
        return kind ? [configurationListLabel(kind)] : [];
      })
    ),
  ];
  const noChange =
    !events.length &&
    plan.constraints_satisfied &&
    (groups.length
      ? groups.every((group) => group.status === "unchanged")
      : plan.proposal.proposal_safe &&
        plan.proposal.source_complete &&
        !plan.proposal.requires_refresh &&
        !plan.proposal.requires_review &&
        plan.roles.every((role) =>
          (role.recommendations ?? []).every(
            (r) => r.action === "retain" || r.action === "investigate"
          )
        ));

  return (
    <div className="space-y-4">
      <p className="text-ink-muted text-sm">
        {noChange
          ? "Your selected relay lists are already up to date."
          : "Review which relays will change. Publishing updates only the lists shown here."}
      </p>
      {refreshedMemberships.length ? (
        <div className="border-edge rounded-xl border p-3 text-sm">
          <h3 className="text-ink font-semibold">Different from the previous review</h3>
          <ul className="mt-1 space-y-1">
            {refreshedMemberships.map(({ role, added, removed }) => (
              <li className="break-all" key={role}>
                <span className="font-medium">{roleLabel(role)}.</span>{" "}
                {added.length ? `Now includes ${added.map(({ url }) => url).join(", ")}. ` : ""}
                {removed.length
                  ? `No longer includes ${removed.map(({ url }) => url).join(", ")}.`
                  : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {groups.length ? (
        <ul className="border-edge divide-edge divide-y rounded-xl border px-3 text-sm">
          {groups.map((group) => (
            <li key={group.coordinate.kind} className="space-y-1 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">{configurationListLabel(group.coordinate.kind)}</span>
                <Pill>{groupLabels[group.status]}</Pill>
              </div>
              {group.blocking_reasons
                ?.filter(({ code }) => code !== "no_change")
                .map(({ code, text }) => (
                  <p key={`${code}-${text}`} className="text-ink-muted text-xs">
                    {relayReasonText(code, text)}
                  </p>
                ))}
            </li>
          ))}
        </ul>
      ) : !plan.proposal.proposal_safe && !noChange ? (
        <p className="text-ink-soft text-sm font-medium">
          We need a current relay list before these changes can be applied.
        </p>
      ) : null}
      {!plan.constraints_satisfied ? (
        <p className="text-ink-soft text-sm font-medium">
          These changes cannot be applied with the current requirements. Edit the relays or change
          the preferences that block them.
        </p>
      ) : null}
      {reasons.length ? (
        <div className="border-edge space-y-2 rounded-xl border p-3 text-sm">
          {ungroupedLists.length ? (
            <p className="font-medium">{ungroupedLists.join(" · ")}</p>
          ) : null}
          <ul className="space-y-2">
            {reasons.map(({ code, text }) => (
              <li key={`${code}-${text}`}>{relayReasonText(code, text)}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {plan.proposal.warnings?.map(({ code, text }, index) => (
        <p className="text-ink-muted text-sm" key={`${code}-${index}`}>
          {relayReasonText(code, text)}
        </p>
      ))}
      {plan.shared_configuration?.some(({ kind }) => kind === 10002) ? (
        <p className="text-ink-muted text-sm">
          Public inbox and outbox publish together. Marmot can use the same outbox.
        </p>
      ) : null}
      <div className="grid items-start gap-x-6 gap-y-4 md:grid-cols-2">
        {plan.roles.map((role) => {
          const selected = role.selection.selected;
          const entry = config.account.roles.find((entry) => entry.role === role.role);
          const kind =
            role.role === "keypackage" &&
            (sources?.some((event) => event.kind === 10002) ||
              config.account.keypackage_discovery === "nip65_outbox")
              ? 10002
              : relayKinds[role.role];
          const source = sources?.find((event) => event.kind === kind);
          const current = [
            ...new Set(
              source
                ? roleRelaysFromTags(role.role, source.kind, source.tags).map(
                    (url) => normalizeRelayEndpoint(url) ?? url
                  )
                : role.role.startsWith("public_") && config.account.modern_public === "empty"
                  ? []
                  : (entry?.relays ?? []).map(({ url }) => normalizeRelayEndpoint(url) ?? url)
            ),
          ];
          const next = selected?.map(({ url }) => normalizeRelayEndpoint(url) ?? url) ?? [];
          const changes = {
            added: next.filter((url) => !current.includes(url)),
            removed: current.filter((url) => !next.includes(url)),
            kept: next.filter((url) => current.includes(url)),
          };
          const rows = selected
            ? [
                ...changes.added.map((url) => ({ url, change: "Add" as const })),
                ...changes.removed.map((url) => ({ url, change: "Remove" as const })),
                ...changes.kept.map((url) => ({ url, change: "Keep" as const })),
              ]
            : [];
          const compact = rows.filter(({ change }) => change !== "Keep").slice(0, 4);
          const coverage = role.selection.known_weight > 0 && role.role.startsWith("public_");
          const recommendations = role.recommendations ?? [];
          const ranked =
            role.ranking ??
            evidence?.roles.find((entry) => entry.role === role.role)?.ranking ??
            [];
          const privacyIncomplete =
            role.role === "dm_inbox" &&
            role.selection.unsatisfied_constraints?.some(
              ({ code }) => code === "privacy_unverified"
            );
          const rankedByUrl = new Map(ranked.map((relay) => [relay.url, relay]));
          const selectedByUrl = new Map((selected ?? []).map((relay) => [relay.url, relay]));
          const probeChecks = probeLabels[role.role] ?? [];
          const freshPositive = (urls: string[], key: string) =>
            urls.filter((url) => {
              const observation = rankedByUrl.get(url)?.capabilities?.[key];
              if (
                !observation?.observed_at ||
                !["verified", "observed"].includes(observation.status)
              )
                return false;
              const age = Date.parse(plan.generated_at) - Date.parse(observation.observed_at);
              return age >= 0 && age <= 7 * 24 * 60 * 60 * 1000;
            }).length;
          function evidenceFor({ url, change }: (typeof rows)[number]) {
            const item = recommendations.find((item) =>
              change === "Add" ? item.suggested === url : item.current === url
            );
            const relay = rankedByUrl.get(url);
            const pick = selectedByUrl.get(url);
            const reasons = (item?.reason_codes ?? []).flatMap((code) => {
              const text =
                evidenceLabels[code] ??
                relay?.reasons?.find((reason) => reason.code === code)?.text;
              return text ? [text] : [];
            });
            const observed = Object.values(relay?.capabilities ?? {})
              .flatMap(({ observed_at }) => (observed_at ? [observed_at] : []))
              .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
            const confidence = item?.confidence_label ?? relay?.confidence_label;
            const coverageText = !coverage
              ? undefined
              : change === "Remove" && relay && relay.cohort_coverage > 0
                ? `Declared by ${share(relay.cohort_coverage)} of measured neighborhood weight. Some of those accounts may also declare other relays.`
                : change === "Add" && pick && pick.unique_coverage > 0
                  ? `Covers ${share(pick.unique_coverage)} of measured neighborhood weight uniquely among proposed relays.`
                  : undefined;
            return (
              <div className="text-ink-muted mt-1 space-y-1 text-xs">
                {reasons.length ? (
                  <p>{reasons.slice(0, 2).join(" ")}</p>
                ) : (
                  <p>
                    {item?.text ?? (change === "Remove" ? "The individual impact is unknown." : "")}
                  </p>
                )}
                {coverageText ? <p>{coverageText}</p> : null}
                {confidence || observed ? (
                  <p>
                    {[
                      confidence && `${confidence} confidence`,
                      observed && `Latest recorded capability ${dateLabel(observed)}`,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                ) : null}
                {item?.limitations?.length ? <p>{item.limitations.join(" ")}</p> : null}
              </div>
            );
          }
          return (
            <section key={role.role} className="border-edge space-y-2 border-t pt-3">
              <h4 className="text-ink text-sm font-semibold">{roleLabel(role.role)}</h4>
              {selected ? (
                <p className="text-ink-soft text-sm">
                  {current.length} → {next.length} relays · {changes.added.length} added ·{" "}
                  {changes.removed.length} removed
                </p>
              ) : null}
              {privacyIncomplete ? (
                <p className="text-ink-soft text-xs font-medium">
                  {relayReasonText("privacy_unverified", "")}
                </p>
              ) : null}
              {compact.length ? (
                <ul className="space-y-2">
                  {compact.map((row) => {
                    const { url, change } = row;
                    return (
                      <li key={`${url}-${change}`} className="text-sm">
                        <div className="flex items-baseline gap-2">
                          <Pill tone={change === "Add" ? "entity" : "neutral"}>{change}</Pill>
                          <span className="font-mono text-xs break-all">{url}</span>
                        </div>
                        {evidenceFor(row)}
                      </li>
                    );
                  })}
                </ul>
              ) : selected ? null : (
                <p className="text-ink-muted text-sm">
                  We couldn’t find a relay list that meets these preferences.
                </p>
              )}
              {rows.length ? (
                <Disclosure
                  title="All changes and reasons"
                  description={`${changes.added.length} added · ${changes.removed.length} removed · ${changes.kept.length} retained`}
                >
                  <ul className="divide-edge divide-y text-sm">
                    {rows.map((row) => {
                      const { url, change } = row;
                      return (
                        <li key={`${url}-${change}`} className="space-y-2 py-2">
                          <p className="break-all">
                            <strong>{change}</strong> {url}
                          </p>
                          {evidenceFor(row)}
                          <div className="flex flex-wrap gap-2">
                            <Button
                              size="sm"
                              variant="chip"
                              onClick={() => addCandidate(role.role, url, "pinned")}
                            >
                              Pin for next run
                            </Button>
                            <Button
                              size="sm"
                              variant="chip"
                              onClick={() => addCandidate(role.role, url, "excluded")}
                            >
                              Exclude for next run
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </Disclosure>
              ) : null}
              <Disclosure title="Scoring and evidence">
                {selected && probeChecks.length ? (
                  <div className="space-y-1 text-xs">
                    <p className="text-ink-soft font-medium">
                      Relays with a positive probe in the last seven days
                    </p>
                    <ul className="text-ink-muted space-y-1">
                      {probeChecks.map(([key, label]) => (
                        <li key={key}>
                          {label} · {freshPositive(current, key)}/{current.length} current →{" "}
                          {freshPositive(next, key)}/{next.length} proposed
                        </li>
                      ))}
                    </ul>
                    <p className="text-ink-muted">
                      These checks use probe events and subscriptions. Your delivery depends on the
                      relays your clients and contacts use.
                    </p>
                  </div>
                ) : null}
                {coverage ? (
                  <p className="text-ink-muted text-xs">
                    Declared neighborhood overlap {share(role.selection.current_coverage)} →{" "}
                    {share(role.selection.proposed_coverage)}. This compares relay lists people in
                    the sample published. Delivery depends on the relays people and apps use.{" "}
                    {role.selection.coverage_definition}
                  </p>
                ) : null}
                {plan.stats_computed_at ? (
                  <p className="text-ink-muted text-xs">
                    Public declaration statistics computed {dateLabel(plan.stats_computed_at)}
                  </p>
                ) : null}
                <p className="text-ink-muted text-xs">
                  {plan.cohort.used === "personalized"
                    ? `${plan.cohort.size} accounts in the sampled neighborhood`
                    : "Global adoption estimates used because account-specific evidence was limited"}
                  {role.selection.unknown_weight > 0
                    ? ` · ${share(role.selection.unknown_weight / (role.selection.known_weight + role.selection.unknown_weight))} of sample weight lacked declarations`
                    : ""}
                </p>
                <p className="text-ink-muted text-xs">
                  {role.selection.operator_count} operator groups · Largest share{" "}
                  {share(role.selection.max_operator_share)}
                </p>
                {[
                  ...(role.selection.unsatisfied_constraints ?? []),
                  ...(role.selection.qualifications ?? []),
                ].map(({ code, text }, index) => (
                  <p key={`${code}-${index}`} className="text-ink-muted mt-2 text-xs">
                    {relayReasonText(code, text)}
                  </p>
                ))}
                {ranked
                  .filter(({ url }) => rows.some((row) => row.url === url))
                  .map(({ url, score, confidence_label, components }) => (
                    <p key={url} className="text-ink-muted mt-2 text-xs break-all">
                      {url} · Score {score?.toFixed(2) ?? "unavailable"} · {confidence_label}{" "}
                      confidence ·{" "}
                      {Object.entries(components)
                        .map(([name, value]) => `${name} ${value.toFixed(2)}`)
                        .join(", ")}
                    </p>
                  ))}
              </Disclosure>
            </section>
          );
        })}
      </div>
      {events.length ? (
        <Disclosure
          title="Exact relay configuration"
          description="See the full list and all role memberships"
        >
          <RelayMemberships value={exact} label="Exact proposed relay memberships" />
          {events
            .filter(({ kind }) => !primaryRoles.some((role) => relayKinds[role] === kind))
            .map((event) => (
              <div key={event.kind} className="text-sm">
                <h4 className="text-ink font-semibold">{configurationListLabel(event.kind)}</h4>
                <ul className="font-mono text-xs break-all">
                  {roleRelaysFromTags("", event.kind, event.tags ?? []).map((url) => (
                    <li key={url}>{url}</li>
                  ))}
                </ul>
              </div>
            ))}
        </Disclosure>
      ) : null}
      <Disclosure title="Protocol and source details">
        <ul className="text-ink-muted space-y-1 text-sm">
          {events.map((event) => {
            const previousEvent =
              previous && proposalEvents(previous).find(({ kind }) => kind === event.kind);
            const patchChanged =
              previousEvent &&
              JSON.stringify([previousEvent.tags, previousEvent.content]) !==
                JSON.stringify([event.tags, event.content]);
            return (
              <li key={event.kind} className="space-y-2">
                <p>
                  Kind {event.kind} · {event.change ?? "Operation unknown"}{" "}
                  {event.based_on_event_id ? (
                    <span className="break-all">· Source {event.based_on_event_id}</span>
                  ) : null}
                </p>
                {previousEvent?.based_on_event_id &&
                previousEvent.based_on_event_id !== event.based_on_event_id ? (
                  <p className="break-all">Previous source {previousEvent.based_on_event_id}</p>
                ) : null}
                <p className="text-ink font-medium">Event content and ordered tags</p>
                <pre className="bg-surface-sunken max-h-56 overflow-auto rounded-lg p-2 text-xs break-all whitespace-pre-wrap">
                  {JSON.stringify({ content: event.content, tags: event.tags ?? [] }, null, 2)}
                </pre>
                {patchChanged ? (
                  <details>
                    <summary className="text-link cursor-pointer">
                      Previous event content and tags
                    </summary>
                    <pre className="bg-surface-sunken max-h-56 overflow-auto rounded-lg p-2 text-xs break-all whitespace-pre-wrap">
                      {JSON.stringify(
                        { content: previousEvent.content, tags: previousEvent.tags ?? [] },
                        null,
                        2
                      )}
                    </pre>
                  </details>
                ) : null}
              </li>
            );
          })}
          {plan.shared_configuration?.map(({ kind, note }) => (
            <li key={kind}>{note}</li>
          ))}
        </ul>
      </Disclosure>
    </div>
  );
}
