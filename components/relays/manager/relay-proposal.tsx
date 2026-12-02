import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Pill } from "@/components/ui/pill";
import type { RelayConfig, RelayPlan, SignedEvent } from "@/lib/api/schemas/relay-manager";
import { proposalEvents } from "@/lib/relays/manager/apply";
import { normalizeRelayEndpoint } from "@/lib/relays/manager/identity";
import {
  configurationListLabel,
  relayHost,
  relayReasonText,
  roleLabel,
  roleRelaysFromTags,
  share,
} from "@/lib/relays/manager/presentation";
import type { CandidateAction } from "./relay-candidates";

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
  ready_for_source_check: "Ready to check and apply",
  owner_review_required: "Requires your authorization",
  source_refresh_required: "Requires a fresh relay check",
  constraints_unsatisfied: "Blocked by requirements",
  unsafe: "Blocked",
  unchanged: "Unchanged",
};

export function ProposalComparison({
  plan,
  config,
  sources,
  evidence,
  addCandidate,
}: {
  plan: RelayPlan;
  config: RelayConfig;
  sources?: SignedEvent[];
  evidence?: RelayPlan;
  addCandidate: CandidateAction;
}) {
  const events = proposalEvents(plan);
  const groups = plan.proposal.event_groups ?? [];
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
          : "Review the draft below. Your current relay lists stay in place until publication."}
      </p>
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
        <p className="text-ink-soft text-sm font-medium">Unsafe or incomplete proposal</p>
      ) : null}
      {!plan.constraints_satisfied ? (
        <p className="text-ink-soft text-sm font-medium">
          A mandatory requirement remains unsatisfied.
        </p>
      ) : null}
      {reasons.length && !groups.length ? (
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
        const current = source
          ? roleRelaysFromTags(role.role, source.kind, source.tags).map(
              (url) => normalizeRelayEndpoint(url) ?? url
            )
          : role.role.startsWith("public_") && config.account.modern_public === "empty"
            ? []
            : (entry?.relays ?? []).map((relay) => relay.url);
        const next = selected?.map(({ url }) => url) ?? [];
        const rows = selected
          ? [
              ...next
                .filter((url) => !current.includes(url))
                .map((url) => ({ url, change: "Add" })),
              ...current
                .filter((url) => !next.includes(url))
                .map((url) => ({ url, change: "Remove" })),
              ...next
                .filter((url) => current.includes(url))
                .map((url) => ({ url, change: "Keep" })),
            ]
          : [];
        const compact = rows.filter(({ change }) => change !== "Keep").slice(0, 4);
        const coverage = role.selection.known_weight > 0 && role.role.startsWith("public_");
        const recommendations = role.recommendations ?? [];
        const ranked =
          role.ranking ?? evidence?.roles.find((entry) => entry.role === role.role)?.ranking ?? [];
        const privacyIncomplete =
          role.role === "dm_inbox" &&
          role.selection.unsatisfied_constraints?.some(({ code }) => code === "privacy_unverified");
        const reasonFor = (url: string) =>
          recommendations.find((item) => item.suggested === url || item.current === url)?.text;
        return (
          <section key={role.role} className="border-edge space-y-2 rounded-xl border p-3">
            <h4 className="text-ink text-sm font-semibold">{roleLabel(role.role)}</h4>
            {privacyIncomplete ? (
              <p className="text-ink-soft text-xs font-medium">
                {relayReasonText("privacy_unverified", "")}
              </p>
            ) : null}
            {coverage ? (
              <p className="text-ink-muted text-xs">
                Declared neighborhood overlap {share(role.selection.current_coverage)} →{" "}
                {share(role.selection.proposed_coverage)}
              </p>
            ) : null}
            {compact.length ? (
              <ul className="space-y-2">
                {compact.map(({ url, change }) => (
                  <li key={`${url}-${change}`} className="text-sm">
                    <div className="flex items-baseline gap-2">
                      <Pill tone={change === "Add" ? "entity" : "neutral"}>{change}</Pill>
                      <span className="break-all" title={url}>
                        {relayHost(url)}
                      </span>
                    </div>
                    {reasonFor(url) ? (
                      <p className="text-ink-muted mt-1 text-xs">{reasonFor(url)}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-ink-muted text-xs">
                {selected
                  ? `${next.length} retained`
                  : "The service could not select a relay list."}
              </p>
            )}
            {rows.length ? (
              <Disclosure
                title="All changes and reasons"
                description={`${rows.filter(({ change }) => change === "Add").length} added · ${rows.filter(({ change }) => change === "Remove").length} removed · ${rows.filter(({ change }) => change === "Keep").length} retained`}
              >
                <ul className="divide-edge divide-y text-sm">
                  {rows.map(({ url, change }) => (
                    <li key={`${url}-${change}`} className="space-y-2 py-2">
                      <p className="break-all">
                        <strong>{change}</strong> {url}
                      </p>
                      {reasonFor(url) ? (
                        <p className="text-ink-muted text-xs">{reasonFor(url)}</p>
                      ) : null}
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
                  ))}
                </ul>
              </Disclosure>
            ) : null}
            <Disclosure title="Scoring and evidence">
              {coverage ? (
                <p className="text-ink-muted text-xs">
                  {role.selection.coverage_definition} Event delivery is outside this measurement.
                </p>
              ) : null}
              <p className="text-ink-muted text-xs">
                {role.selection.operator_count} operator groups · Largest share{" "}
                {share(role.selection.max_operator_share)}
              </p>
              {[
                ...(role.selection.unsatisfied_constraints ?? []),
                ...(role.selection.qualifications ?? []),
              ].map(({ code, text }, index) => (
                <p key={`${code}-${index}`} className="text-ink-muted mt-2 text-xs">
                  {relayReasonText(code, text)} ({code})
                </p>
              ))}
              {recommendations.map((item, index) => (
                <p key={index} className="text-ink-muted mt-2 text-xs">
                  {item.text} {item.reason_codes?.join(", ")} {item.limitations?.join(" ")}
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
      <Disclosure title="Protocol and source details">
        <ul className="text-ink-muted space-y-1 text-sm">
          {events.map((event) => (
            <li key={event.kind}>
              Kind {event.kind} · {event.change ?? "Operation unknown"}{" "}
              {event.based_on_event_id ? (
                <span className="break-all">· Source {event.based_on_event_id}</span>
              ) : null}
            </li>
          ))}
          {plan.shared_configuration?.map(({ kind, note }) => (
            <li key={kind}>{note}</li>
          ))}
        </ul>
      </Disclosure>
    </div>
  );
}
