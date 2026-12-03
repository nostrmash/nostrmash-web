import type {
  OptimizeRequest,
  ProposedRelayEvent,
  RelayConfig,
  RelayPlan,
} from "@/lib/api/schemas/relay-manager";
import { projectPublicSample } from "./account-state";
import { indexedRelaySource, kindsFor, proposalEvents, type SourceEvidence } from "./apply";
import { configurationListLabel, roleLabel, roleRelaysFromTags } from "./presentation";

type Roles = NonNullable<OptimizeRequest["roles"]>;
type Area = { kind: number; label: string; roles: Roles; title: string; benefit: string };
type ListStatus = "published" | "legacy" | "empty" | "absent" | "uncertain" | "deleted";

export const setupAreas: Area[] = [
  {
    kind: 10002,
    label: "Posts",
    roles: ["public_inbox", "public_outbox"],
    title: "Improve where posts are found",
    benefit: "This can help clients find your posts and send replies to you.",
  },
  {
    kind: 10050,
    label: "Messages",
    roles: ["dm_inbox"],
    title: "Review message relay changes",
    benefit: "This gives compatible apps updated addresses for delivering private messages.",
  },
  {
    kind: 10007,
    label: "Search",
    roles: ["search"],
    title: "Review search relay changes",
    benefit: "Compatible apps use a Search list when looking up posts or people.",
  },
];

export const listName = (kind: number) =>
  setupAreas.find((area) => area.kind === kind)?.label ?? configurationListLabel(kind);

export function relayListName(kind: number) {
  if (kind === 10002) return "post relays";
  if (kind === 10050) return "message relays";
  if (kind === 10007) return "search relays";
  return configurationListLabel(kind).toLowerCase();
}

export function listStatus(
  config: RelayConfig,
  evidence: SourceEvidence | undefined,
  area: Area
): ListStatus {
  const { kind, roles } = area;
  if (!evidence || evidence.completeHosts < 2 || evidence.unresolvedKinds?.has(kind))
    return "uncertain";
  if (evidence.deletedKinds.has(kind)) return "deleted";
  const source = evidence.sources.find((event) => event.kind === kind);
  if (source)
    return roles.some((role) => roleRelaysFromTags(role, kind, source.tags).length)
      ? "published"
      : "empty";
  if (kind === 10002) {
    if (
      evidence.unresolvedKinds?.has(3) ||
      config.public_configuration?.legacy.state === "unreadable"
    )
      return "uncertain";
    if (
      evidence.sources.some((event) => event.kind === 3) &&
      config.account.legacy_public === "present"
    )
      return "legacy";
  }
  const indexed = indexedRelaySource(config, kind);
  if (
    indexed.id ||
    indexed.requiresRefresh ||
    !["missing", "no_declaration"].includes(indexed.status) ||
    config.account.roles.some(
      (entry) =>
        roles.some((role) => role === entry.role) &&
        (entry.truncated || entry.availability === "present" || entry.availability === "empty")
    )
  )
    return "uncertain";
  return "absent";
}

export function withCheckedSources(
  input: OptimizeRequest,
  config: RelayConfig,
  evidence?: SourceEvidence
): OptimizeRequest {
  if (!evidence) return input;
  const kinds = new Set([10002, 10006, 3, ...kindsFor(input.roles ?? [])]);
  const v2 = Boolean(config.public_configuration);
  const sources = config.blocklist ? (evidence.candidates ?? evidence.sources) : evidence.sources;
  return {
    ...input,
    source_events: sources.filter(({ kind }) => kinds.has(kind) && (v2 || kind !== 3)),
    ...(v2 && evidence.deletions.length ? { deletion_events: evidence.deletions } : {}),
  };
}

export function canReviewPlan(plan: RelayPlan) {
  if (
    !plan.constraints_satisfied ||
    plan.blocklist?.requires_refresh ||
    !proposalEvents(plan).length
  )
    return false;
  const { event_groups, scope_validated, ready_to_sign, requires_review, proposal_safe } =
    plan.proposal;
  if (!event_groups?.length) return ready_to_sign && proposal_safe && !requires_review;
  return (
    Boolean(scope_validated) &&
    event_groups.every(
      ({ status, operation, event, structurally_valid, constraints_satisfied, blocking_reasons }) =>
        (status === "unchanged" && operation === "unchanged") ||
        (event?.proposal_safe &&
          structurally_valid &&
          constraints_satisfied &&
          !blocking_reasons?.length &&
          ["ready_for_source_check", "owner_review_required"].includes(status))
    )
  );
}

export function planIssue(plan: RelayPlan, kind?: number) {
  const group = plan.proposal.event_groups?.find(({ coordinate }) => coordinate.kind === kind);
  return (
    group?.blocking_reasons?.find(({ code }) => code !== "no_change")?.text ??
    plan.proposal.blocking_reasons?.find(({ code }) => code !== "no_change")?.text ??
    plan.unsatisfied_constraints?.[0]?.text
  );
}

export function membershipChanges(
  event: ProposedRelayEvent,
  config: RelayConfig,
  evidence?: SourceEvidence
) {
  const { kind } = event;
  const source = evidence?.sources.find((entry) => entry.kind === kind);
  const baseline =
    kind === 10002 && event.change === "creation" && evidence
      ? projectPublicSample(config, evidence)
      : config;
  const roles = setupAreas.find((area) => area.kind === kind)?.roles ??
    ({ 10051: ["keypackage"], 10012: ["favorite"], 10102: ["wiki"] } as Record<number, string[]>)[
      kind
    ] ?? ["relay"];
  return roles.map((role) => {
    const current = source
      ? roleRelaysFromTags(role, kind, source.tags)
      : event.change === "recreation"
        ? []
        : (baseline.account.roles
            .find((entry) => entry.role === role)
            ?.relays.map(({ url }) => url) ?? []);
    const proposed = roleRelaysFromTags(role, kind, event.tags ?? []);
    return {
      role,
      label:
        role === "public_outbox"
          ? "Where you publish"
          : role === "public_inbox"
            ? "Where replies reach you"
            : roleLabel(role),
      current,
      proposed,
      added: proposed.filter((url) => !current.includes(url)),
      removed: current.filter((url) => !proposed.includes(url)),
    };
  });
}

export function recommendationLimit(kind: number) {
  if (kind === 10050)
    return "Delivery and recipient-only access depend on the relay and your app. Changing the list won’t move older messages.";
  if (kind === 10007) return "Search coverage and access can vary by relay and app.";
  return "Reach and write access depend on the relays your app and other people’s apps use.";
}

export function suggestionReason(plan: RelayPlan, kind: number) {
  const roles = setupAreas.find((area) => area.kind === kind)?.roles ?? [];
  const matches = plan.roles.filter(({ role }) => roles.includes(role));
  if (
    kind === 10007 &&
    matches.some(({ recommendations }) =>
      recommendations?.some(
        ({ action, reason_codes }) =>
          (action === "add" || action === "replace") && !reason_codes?.includes("search_verified")
      )
    )
  )
    return "At least one proposed relay lacks a verified Search result. Try it before relying on it.";
  if (matches.some(({ selection }) => selection.proposed_coverage > selection.current_coverage))
    return "The suggested relays overlap with more of the public relay lists the service checked.";
  if (kind === 10050)
    return "The service uses available evidence about message support to choose these candidates.";
  if (kind === 10007)
    return "The service uses available evidence about search support to choose these candidates.";
  return "The service compares public relay use and observed reachability when choosing these addresses.";
}
