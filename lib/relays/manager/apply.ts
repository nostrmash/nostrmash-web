import { applicationContract } from "@/lib/api/schemas/relay-manager";
import type {
  OptimizeRequest,
  ProposedRelayEvent,
  RelayConfig,
  RelayPlan,
  SignedEvent,
  UnsignedEvent,
} from "@/lib/api/schemas/relay-manager";
import type { NostrSigner } from "@/lib/nostr/browser-signer";
import { normalizeRelayEndpoint, secureSocketUrl } from "./identity";
import { roleRelaysFromTags } from "./presentation";
import {
  compareEvents,
  eventPayload,
  readRelaySources,
  readRelayDeletions,
  validateSignedEvent,
  type RelayAuthentication,
} from "./protocol";

const discovery = ["wss://purplepag.es", "wss://relay.damus.io", "wss://nos.lol"];
export const observedListRoles: Readonly<Record<number, string>> = {
  10006: "blocked",
  10007: "search",
  10050: "dm_inbox",
  10051: "keypackage",
  10012: "favorite",
  10102: "wiki",
};
const writableKinds: Record<string, number> = {
  public_inbox: 10002,
  public_outbox: 10002,
  dm_inbox: 10050,
  search: 10007,
  keypackage: 10051,
  favorite: 10012,
  wiki: 10102,
};

export function roleCanOptimize(role: string) {
  return Object.hasOwn(writableKinds, role);
}

export function kindsFor(roles: string[]) {
  return new Set(
    roles.flatMap((role) => {
      if (role === "keypackage") return [10002, 10051];
      return roleCanOptimize(role) ? [writableKinds[role]!] : [];
    })
  );
}

function uniqueTargets(endpoints: string[], limit: number, distinctHosts = false) {
  const targets = new Map<string, string>();
  for (const endpoint of endpoints) {
    const url = secureSocketUrl(endpoint);
    if (!url) continue;
    const parsed = new URL(url);
    const key = distinctHosts ? parsed.hostname.replace(/\.$/, "") : parsed.href;
    if (!targets.has(key)) targets.set(key, url);
    if (targets.size >= limit) break;
  }
  return [...targets.values()];
}

function endpointKey(value: string) {
  const normalized = normalizeRelayEndpoint(value);
  return normalized ? new URL(normalized).href : undefined;
}

export function relayAllowed(config: RelayConfig, url: string) {
  const candidate = secureSocketUrl(url);
  return Boolean(
    candidate &&
    !config.account.roles
      .find((entry) => entry.role === "blocked")
      ?.relays.some((relay) => endpointKey(relay.url) === endpointKey(candidate))
  );
}

export function relayTargets(config: RelayConfig, plan?: RelayPlan, hints: string[] = []) {
  const allowed = (url: string) => relayAllowed(config, url);
  const declared = (role: string) =>
    (config.account.roles.find((entry) => entry.role === role)?.relays ?? [])
      .filter((relay) => relay.public_safe && allowed(relay.url))
      .map((relay) => relay.url);
  const trusted = discovery.filter(allowed);
  const current = declared("public_outbox");
  const inbox = declared("public_inbox");
  const byKind: Record<number, string[]> = {};
  const events = plan ? proposalEvents(plan) : [];
  const proposedPublic = events.find(({ kind }) => kind === 10002);
  for (const event of events) {
    const outbox = proposedPublic
      ? roleRelaysFromTags("public_outbox", 10002, proposedPublic.tags ?? []).filter(allowed)
      : current;
    const active = outbox.map((url) => new URL(url).href);
    const retained = current.filter((url) => active.includes(new URL(url).href));
    const selected = outbox.filter(
      (url) => !retained.some((entry) => new URL(entry).href === new URL(url).href)
    );
    const preferred =
      event.kind === 10002
        ? uniqueTargets([...uniqueTargets(selected, retained.length ? 2 : 3), ...retained], 3)
        : uniqueTargets(retained, 2);
    // Relay-list events are discoverable on directory relays. DM mailbox
    // endpoints receive messages and are not assumed to be list directories.
    byKind[event.kind] = uniqueTargets([...preferred, ...trusted], 5);
  }
  return {
    sources: uniqueTargets([...trusted, ...hints.filter(allowed), ...current, ...inbox], 6, true),
    publish: uniqueTargets([...Object.values(byKind).flat(), ...trusted], 8),
    byKind,
  };
}

function deletesCoordinate(kind: number, pubkey: string, deletion: SignedEvent) {
  return deletion.tags.some(([type, value]) => type === "a" && value === `${kind}:${pubkey}:`);
}

export function deletesRelayEvent(event: SignedEvent, deletion: SignedEvent) {
  if (deletion.pubkey !== event.pubkey) return false;
  return deletion.tags.some(([type, value]) =>
    type === "e"
      ? value === event.id
      : type === "a" &&
        value === `${event.kind}:${event.pubkey}:` &&
        deletion.created_at >= event.created_at
  );
}

export type SourceEvidence = {
  sources: SignedEvent[];
  candidates?: SignedEvent[];
  deletions: SignedEvent[];
  deletedKinds: Map<number, SignedEvent[]>;
  completeHosts: number;
  unresolvedKinds?: Set<number>;
};

export type ReceiptSource = {
  id: string;
  kind: number;
  createdAt: number;
  relays: string[];
};

export function indexedRelaySource(config: RelayConfig, kind: number) {
  const indexed = config.sources.find((source) => source.kind === kind && !source.d_tag);
  const structured =
    kind === 10002
      ? config.public_configuration?.modern
      : kind === 3
        ? config.public_configuration?.legacy
        : kind === 10006
          ? config.blocklist
          : undefined;
  const role = config.account.roles.find(
    (entry) =>
      entry.event_id &&
      (entry.relays.some((relay) => relay.source_kind === kind) ||
        (observedListRoles[kind] === entry.role && !entry.relays.length) ||
        (kind === 10002 &&
          entry.role.startsWith("public_") &&
          config.account.modern_public !== "missing"))
  );
  const id =
    structured?.event_id ??
    indexed?.canonical_event_id ??
    indexed?.projection_event_id ??
    role?.event_id ??
    structured?.deletion?.target_event_id ??
    indexed?.deletion?.target_event_id;
  return {
    id,
    createdAt:
      structured?.created_at ??
      (indexed?.canonical_event_id === id ? indexed?.canonical_created_at : undefined) ??
      (role?.event_id === id ? role?.created_at : undefined) ??
      (structured?.deletion?.target_event_id === id
        ? structured?.deletion?.target_created_at
        : undefined),
    status:
      structured?.state ?? indexed?.status ?? (role?.event_id ? role.availability : "missing"),
    requiresRefresh:
      (kind === 10006 ? config.blocklist?.requires_refresh : undefined) ??
      indexed?.requires_refresh,
    deletion: structured?.deletion ?? indexed?.deletion,
  };
}

function eventIdDeletion(id: string | undefined, deletion: SignedEvent) {
  return Boolean(id && deletion.tags.some(([tag, value]) => tag === "e" && value === id));
}

function supersedes(candidate: SignedEvent, indexed: { id?: string; createdAt?: number }) {
  return Boolean(
    indexed.createdAt &&
    (candidate.created_at > indexed.createdAt ||
      (candidate.created_at === indexed.createdAt && indexed.id && candidate.id < indexed.id))
  );
}

function distinctEvents(samples: { events: SignedEvent[] }[]) {
  return [
    ...new Map(
      samples.flatMap(({ events }) => events.map((event) => [event.id, event] as const))
    ).values(),
  ];
}

export async function refreshSourceEvidence(
  config: RelayConfig,
  request: OptimizeRequest,
  signal: AbortSignal,
  options: {
    authenticate?: RelayAuthentication;
    hints?: string[];
    inspectPublic?: boolean;
    knownEvents?: SignedEvent[];
    receiptSources?: ReceiptSource[];
  } = {}
): Promise<SourceEvidence> {
  const pubkey = config.account.pubkey;
  const kinds = [
    ...new Set([
      10002,
      10006,
      ...(options.inspectPublic ? [10007, 10050, 10051] : []),
      ...kindsFor(request.roles ?? []),
      ...(options.inspectPublic ||
      config.account.modern_public === "missing" ||
      options.knownEvents?.some(({ kind }) => kind === 3)
        ? [3]
        : []),
    ]),
  ];
  const indexed = kinds.map((kind) => indexedRelaySource(config, kind));
  const receipts = (options.receiptSources ?? []).filter(({ kind }) => kinds.includes(kind));
  const indexedIds = [
    ...new Set([...indexed.flatMap(({ id }) => (id ? [id] : [])), ...receipts.map(({ id }) => id)]),
  ];
  const targets = relayTargets(config, undefined, [
    ...receipts.flatMap(({ relays }) => relays),
    ...(options.hints ?? []),
  ]).sources;
  const sourceSamples = await Promise.all(
    targets.map((url) =>
      readRelaySources(url, pubkey, kinds, signal, options.authenticate, indexedIds)
    )
  );
  const candidates = distinctEvents(sourceSamples).sort(compareEvents);
  const known = (options.knownEvents ?? []).filter(
    (event) => event.pubkey === pubkey && kinds.includes(event.kind)
  );
  const ids = [
    ...new Set([...indexedIds, ...candidates.map(({ id }) => id), ...known.map(({ id }) => id)]),
  ];
  const coordinates = kinds.map((kind) => `${kind}:${pubkey}:`);
  const deletionSamples = await Promise.all(
    targets.map((url) =>
      readRelayDeletions(url, pubkey, coordinates, ids, signal, options.authenticate)
    )
  );
  const completeHosts = sourceSamples.filter(
    (sample, index) => sample.complete && deletionSamples[index]?.complete
  ).length;
  if (completeHosts < 2 && !options.inspectPublic) {
    throw new Error(
      "Fewer than two relay hosts completed the source and deletion queries. Refresh the indexed configuration and try again."
    );
  }

  // Partial responders may still supply a valid candidate or tombstone.
  const deletions = distinctEvents(deletionSamples).sort(compareEvents);
  const relevant = new Map<string, SignedEvent>();
  const deletedKinds = new Map<number, SignedEvent[]>();
  const unresolvedKinds = new Set<number>();
  const sources: SignedEvent[] = [];
  const submitted: SignedEvent[] = [];
  for (const [index, kind] of kinds.entries()) {
    const expected = indexed[index]!;
    const matching = candidates.filter((event) => event.kind === kind);
    const receipt = receipts.find((item) => item.kind === kind);
    const coordinate = deletions.find((deletion) => deletesCoordinate(kind, pubkey, deletion));
    const suppressed = new Map<string, SignedEvent>();
    for (const id of new Set([
      ...matching.map(({ id }) => id),
      ...known.filter((event) => event.kind === kind).map(({ id }) => id),
      ...(expected.id ? [expected.id] : []),
      ...(receipt ? [receipt.id] : []),
    ])) {
      const observed =
        matching.find((event) => event.id === id) ?? known.find((event) => event.id === id);
      const time =
        observed?.created_at ??
        (id === receipt?.id ? receipt.createdAt : undefined) ??
        (id === expected.id ? expected.createdAt : undefined);
      const proof =
        coordinate && time && coordinate.created_at >= time
          ? coordinate
          : deletions.find((deletion) => eventIdDeletion(id, deletion));
      if (proof) suppressed.set(id, proof);
    }
    const survivor = matching.find((event) => !suppressed.has(event.id));
    const indexedUnavailable = Boolean(
      expected.id &&
      !suppressed.has(expected.id) &&
      !matching.some((event) => event.id === expected.id) &&
      !(survivor && supersedes(survivor, expected))
    );
    const tombstones = [
      ...new Map([
        ...(coordinate ? [[coordinate.id, coordinate] as const] : []),
        ...[...suppressed.values()].map((proof) => [proof.id, proof] as const),
      ]).values(),
    ];
    const hasSignedDeletion = tombstones.length > 0;
    const knownDeleted = expected.status === "deleted";
    const unresolvedDeleted = knownDeleted && !hasSignedDeletion;
    const unresolvedBlocklist =
      kind === 10006 &&
      (["unreadable", "incomplete", "too_large", "inconsistent", "stale_client"].includes(
        expected.status
      ) ||
        (expected.requiresRefresh && (!knownDeleted || config.blocklist)) ||
        (expected.deletion?.coordinate_deleted_at &&
          (!coordinate || coordinate.created_at < expected.deletion.coordinate_deleted_at)) ||
        (expected.deletion?.target_event_id &&
          expected.deletion.target_deleted_at &&
          !suppressed.has(expected.deletion.target_event_id)));
    const receiptUnavailable = Boolean(
      receipt &&
      !suppressed.has(receipt.id) &&
      !matching.some((event) => event.id === receipt.id) &&
      !(survivor && supersedes(survivor, receipt))
    );
    if (
      indexedUnavailable ||
      unresolvedDeleted ||
      unresolvedBlocklist ||
      receiptUnavailable ||
      (options.inspectPublic && matching.length > 4)
    ) {
      if (options.inspectPublic) {
        unresolvedKinds.add(kind);
        continue;
      }
      throw new Error(
        kind === 10006
          ? "The current account blocklist could not be established. Refresh the account and review a fresh configuration."
          : `The sampled relays and index could not establish the current kind ${kind} source. Refresh the account and try again.`
      );
    }
    if (matching.length > 4 && !options.inspectPublic)
      throw new Error(
        "Too many signed versions were returned for one list. Wait for the relays to agree and try again."
      );
    submitted.push(...matching);
    for (const proof of tombstones) relevant.set(proof.id, proof);
    if (survivor) sources.push(survivor);
    else if (
      hasSignedDeletion &&
      completeHosts >= 2 &&
      (coordinate ||
        matching.length ||
        (expected.id && suppressed.has(expected.id)) ||
        (receipt && suppressed.has(receipt.id)))
    )
      deletedKinds.set(kind, tombstones);
  }
  if (relevant.size > 8 || submitted.length > 32)
    throw new Error(
      "The relevant signed source or deletion evidence exceeds the review limit. Select fewer lists or refresh the account."
    );
  return {
    sources,
    candidates: submitted,
    deletions: [...relevant.values()].sort(compareEvents),
    deletedKinds,
    completeHosts,
    unresolvedKinds,
  };
}

export async function refreshSources(
  config: RelayConfig,
  request: OptimizeRequest,
  signal: AbortSignal,
  options?: Parameters<typeof refreshSourceEvidence>[3]
) {
  const evidence = await refreshSourceEvidence(config, request, signal, options);
  const deleted = evidence.deletedKinds.keys().next().value;
  if (deleted !== undefined) {
    throw new Error(
      `A relay returned a deletion for the latest kind ${deleted} source. Refresh the account before reviewing another proposal.`
    );
  }
  return evidence.sources;
}

export function signedBlocklist(evidence: SourceEvidence) {
  return new Set(
    evidence.sources
      .find((event) => event.kind === 10006)
      ?.tags.flatMap(([tag, value]) => {
        const endpoint = tag === "relay" && value ? endpointKey(value) : undefined;
        return endpoint ? [endpoint] : [];
      }) ?? []
  );
}

export function isBlockedDestination(url: string, blocked: ReadonlySet<string>) {
  const endpoint = endpointKey(url);
  return Boolean(endpoint && blocked.has(endpoint));
}

export function assertPublishableEndpoints(
  event: Pick<UnsignedEvent, "kind" | "tags">,
  destinations: string[],
  blocked: ReadonlySet<string>
) {
  if (hasBlockedEndpoint(event, blocked))
    throw new Error(
      "The signed list contains a relay on the account’s current blocklist. Review a fresh configuration."
    );
  if (destinations.some((url) => isBlockedDestination(url, blocked)))
    throw new Error(
      "An approved publication destination is on the account’s current blocklist. Review a fresh configuration."
    );
}

export function proposalEvents(plan: RelayPlan): ProposedRelayEvent[] {
  const { event_groups, public_relays, lists } = plan.proposal;
  if (event_groups?.length) return event_groups.flatMap(({ event }) => (event ? [event] : []));
  return [...(public_relays ? [public_relays] : []), ...(lists ?? [])];
}

const sorted = (values: readonly string[] | null | undefined) => [...(values ?? [])].sort();
const reasonCodes = (reasons: { code: string }[] | null | undefined) =>
  sorted(reasons?.map(({ code }) => code));

export function reviewIdentity(plan: RelayPlan) {
  const { proposal, blocklist } = plan;
  const groups = [...(proposal.event_groups ?? [])].sort(
    (left, right) => left.coordinate.kind - right.coordinate.kind
  );
  return {
    source: JSON.stringify([
      plan.pubkey,
      [...proposalEvents(plan)]
        .sort((left, right) => left.kind - right.kind)
        .map((event) => [event.kind, event.based_on_event_id, event.based_on_created_at]),
      groups.map((group) => [group.coordinate.kind, group.deletion, group.minimum_created_at]),
    ]),
    patch: JSON.stringify(
      [...proposalEvents(plan)]
        .sort((left, right) => left.kind - right.kind)
        // Tag order is part of the exact payload sent to the signer.
        .map((event) => [event.pubkey, event.kind, event.content, event.tags ?? [], event.change])
    ),
    destinations: JSON.stringify(
      plan.roles
        .map(({ role, selection }) => [role, sorted(selection.selected?.map(({ url }) => url))])
        .sort(([left], [right]) => String(left).localeCompare(String(right)))
    ),
    blocklist: JSON.stringify(
      blocklist && [
        blocklist.state,
        blocklist.event_id,
        blocklist.created_at,
        blocklist.deletion,
        blocklist.requires_refresh,
      ]
    ),
    requirements: JSON.stringify([
      plan.constraints_satisfied,
      reasonCodes(plan.unsatisfied_constraints),
      proposal.application_contract,
      proposal.scope_validated,
      reasonCodes(proposal.blocking_reasons),
      proposalEvents(plan)
        .filter(({ proposal_safe }) => !proposal_safe)
        .map(({ kind }) => kind)
        .sort(),
      groups.map((group) => [
        group.coordinate,
        sorted(group.roles),
        sorted(group.requested_roles),
        group.operation,
        group.status === "source_refresh_required" && group.event
          ? "ready_for_source_check"
          : group.status,
        group.structurally_valid,
        group.constraints_satisfied,
        group.requires_scoped_revalidation,
        sorted(
          group.required_actions?.filter(
            (action) => action !== "check_latest_source" && action !== "check_deletions"
          )
        ),
        reasonCodes(group.blocking_reasons),
      ]),
      sorted(
        plan.shared_configuration?.map(({ roles, kind }) => JSON.stringify([kind, sorted(roles)]))
      ),
      sorted(
        plan.roles.map(({ role, selection }) =>
          JSON.stringify([
            role,
            selection.constraints_satisfied,
            selection.independently_satisfied,
            reasonCodes(selection.unsatisfied_constraints),
          ])
        )
      ),
      // Legacy responses have no scoped event group decisions.
      groups.length ? null : [proposal.proposal_safe, proposal.requires_review],
    ]),
  };
}

export function proposalFingerprint(plan: RelayPlan) {
  return JSON.stringify(reviewIdentity(plan));
}

export function hasUnreviewedDeletion(
  plan: RelayPlan,
  evidence: SourceEvidence,
  reviewed: SignedEvent[] | undefined
) {
  const known = [
    ...(plan.sources ?? []),
    ...(plan.proposal.event_groups ?? []).map(({ coordinate, deletion }) => ({
      kind: coordinate.kind,
      deletion,
    })),
    { kind: 10002, deletion: plan.public_configuration?.modern.deletion },
    { kind: 3, deletion: plan.public_configuration?.legacy.deletion },
    { kind: 10006, deletion: plan.blocklist?.deletion },
  ];
  return evidence.deletions.some(
    (proof) =>
      !reviewed?.some(({ id }) => id === proof.id) &&
      !known.some(
        ({ kind, deletion }) =>
          deletion &&
          ((deletion.coordinate_deleted_at === proof.created_at &&
            deletesCoordinate(kind, plan.pubkey, proof)) ||
            (deletion.target_deleted_at === proof.created_at &&
              eventIdDeletion(deletion.target_event_id, proof)))
      )
  );
}

export function sameRelayTargets(left: ReturnType<typeof relayTargets>, right: typeof left) {
  const fingerprint = (target: typeof left) =>
    JSON.stringify([
      sorted(target.sources),
      sorted(target.publish),
      Object.entries(target.byKind).map(([kind, urls]) => [kind, sorted(urls)]),
    ]);
  return fingerprint(left) === fingerprint(right);
}

export function signingTemplates(
  plan: RelayPlan,
  request: OptimizeRequest,
  sources: SignedEvent[],
  now = Math.floor(Date.now() / 1000)
): UnsignedEvent[] {
  const proposal = plan.proposal;
  const events = proposalEvents(plan);
  if (
    plan.pubkey !== request.pubkey ||
    !proposal.ready_to_sign ||
    !plan.constraints_satisfied ||
    !proposal.proposal_safe ||
    !proposal.source_complete ||
    proposal.requires_review ||
    proposal.requires_refresh ||
    proposal.blocking_reasons?.length ||
    plan.unsatisfied_constraints?.length ||
    plan.roles.some(
      (role) =>
        !role.selection.constraints_satisfied ||
        !role.selection.independently_satisfied ||
        role.selection.unsatisfied_constraints?.length
    ) ||
    !events.length
  ) {
    throw new Error(
      "The optimizer has not marked this replacement ready to sign. Review the source and constraint findings."
    );
  }
  const kinds = kindsFor(request.roles ?? []);
  const seen = new Set<number>();
  const publicReplacement = proposal.public_relays;
  const lists = proposal.lists ?? [];
  if (
    (publicReplacement && publicReplacement.kind !== 10002) ||
    lists.some((e) => e.kind === 10002)
  ) {
    throw new Error(
      "The public inbox, outbox and KeyPackage discovery require a single shared replacement."
    );
  }
  return events.map((event) => {
    const source = sources.find(
      (item) => item.kind === event.kind && item.pubkey === request.pubkey
    );
    if (
      !kinds.has(event.kind) ||
      seen.has(event.kind) ||
      !source ||
      event.pubkey !== request.pubkey ||
      !event.proposal_safe ||
      event.change !== "replacement" ||
      event.based_on_event_id !== source.id ||
      event.based_on_created_at !== source.created_at ||
      event.content !== source.content ||
      (event.kind === 10051 && sources.some((item) => item.kind === 10002))
    ) {
      throw new Error(
        "The proposal does not match the independently refreshed source. Review a new optimization before signing."
      );
    }
    if (source.created_at >= now) {
      throw new Error(
        "The source timestamp is too recent to replace. Wait a moment and refresh again."
      );
    }
    seen.add(event.kind);
    return {
      pubkey: event.pubkey,
      kind: event.kind,
      content: event.content,
      tags: event.tags ?? [],
      created_at: now,
    };
  });
}

function hasBlockedEndpoint(
  event: Pick<UnsignedEvent, "kind" | "tags">,
  blocked: ReadonlySet<string>
) {
  const marker = event.kind === 10002 ? "r" : "relay";
  return event.tags.some(
    ([tag, value]) => tag === marker && value && isBlockedDestination(value, blocked)
  );
}

export function groupSigningTemplates(
  plan: RelayPlan,
  request: OptimizeRequest,
  evidence: SourceEvidence,
  ownerAuthorized: boolean,
  now = Math.floor(Date.now() / 1000)
): UnsignedEvent[] {
  if (plan.blocklist?.requires_refresh)
    throw new Error(
      "The optimizer could not establish the current account blocklist. Refresh and review a fresh configuration."
    );
  const groups = plan.proposal.event_groups;
  if (!plan.proposal.application_contract && !groups?.length) {
    if (evidence.deletedKinds.size)
      throw new Error("A sampled deletion prevents this replacement.");
    const templates = signingTemplates(plan, request, evidence.sources, now);
    const blocked = signedBlocklist(evidence);
    if (templates.some((event) => hasBlockedEndpoint(event, blocked)))
      throw new Error("The requested list contains an endpoint on the account’s signed blocklist.");
    return templates;
  }
  if (
    plan.proposal.application_contract !== applicationContract ||
    !groups?.length ||
    !plan.proposal.scope_validated
  )
    throw new Error("The relay service did not validate the exact set of lists being applied.");
  const scope = request.roles ?? [];
  const covered = groups.flatMap((group) => group.requested_roles).sort();
  if (
    plan.pubkey !== request.pubkey ||
    !scope.length ||
    JSON.stringify([...scope].sort()) !== JSON.stringify(covered) ||
    !plan.constraints_satisfied ||
    plan.unsatisfied_constraints?.length ||
    plan.roles.some(
      ({ selection }) =>
        !selection.constraints_satisfied ||
        !selection.independently_satisfied ||
        selection.unsatisfied_constraints?.length
    )
  )
    throw new Error(
      "Mandatory requirements or the scope of this configuration could not be verified."
    );

  const blocked = signedBlocklist(evidence);
  const seen = new Set<number>();
  const templates: UnsignedEvent[] = [];
  for (const group of groups) {
    const { coordinate, event, operation, status, requested_roles } = group;
    const { kind, pubkey, d_tag } = coordinate;
    if (
      pubkey !== request.pubkey ||
      d_tag ||
      seen.has(kind) ||
      !requested_roles.length ||
      requested_roles.some((role) => !kindsFor([role]).has(kind) || !group.roles.includes(role)) ||
      !group.constraints_satisfied
    )
      throw new Error("The relay service could not validate the exact list or its shared roles.");
    seen.add(kind);
    if (
      operation === "unchanged" &&
      status === "unchanged" &&
      !event &&
      !group.blocking_reasons?.some(({ code }) => code !== "no_change")
    )
      continue;
    if (
      !group.structurally_valid ||
      group.blocking_reasons?.length ||
      group.required_actions?.some(
        (action) =>
          ![
            "check_latest_source",
            "check_deletions",
            "confirm_creation",
            "confirm_recreation",
            "review_shared_configuration",
            "signer_approval",
          ].includes(action)
      )
    )
      throw new Error("An unresolved requirement prevents signing this relay list.");
    if (
      !event ||
      event.kind !== kind ||
      event.pubkey !== pubkey ||
      !event.proposal_safe ||
      event.change !== operation ||
      (kind === 10051 && evidence.sources.some((e) => e.kind === 10002))
    )
      throw new Error(
        "The relay service did not return a publishable patch for the selected list."
      );

    const source = evidence.sources.find((entry) => entry.kind === kind && entry.pubkey === pubkey);
    const tombstones = evidence.deletedKinds.get(kind) ?? [];
    const tags = event.tags ?? [];
    if (
      evidence.completeHosts < 2 ||
      (group.minimum_created_at !== undefined && now < group.minimum_created_at) ||
      (source && now <= source.created_at) ||
      tombstones.some((deletion) => now <= deletion.created_at) ||
      hasBlockedEndpoint({ kind, tags }, blocked)
    )
      throw new Error(
        "Fresh relay evidence, the source timestamp or the account blocklist prevents this update."
      );

    if (operation === "replacement") {
      if (
        status !== "ready_for_source_check" ||
        !source ||
        tombstones.length ||
        event.based_on_event_id !== source.id ||
        event.based_on_created_at !== source.created_at ||
        event.content !== source.content
      )
        throw new Error("The independently refreshed source differs. Review a new proposal.");
      assertPreservedTags(source, tags, requested_roles);
    } else {
      const first =
        operation === "creation" && request.allow_create && !source && !tombstones.length;
      const restoring =
        operation === "recreation" &&
        request.allow_recreate &&
        group.deletion &&
        tombstones.some(
          (proof) =>
            (deletesCoordinate(kind, pubkey, proof) &&
              group.deletion?.coordinate_deleted_at === proof.created_at) ||
            (group.deletion?.target_deleted_at === proof.created_at &&
              proof.tags.some(
                ([tag, value]) => tag === "e" && value === group.deletion?.target_event_id
              ))
        );
      if (
        status !== "owner_review_required" ||
        !ownerAuthorized ||
        (!first && !restoring) ||
        (first && (event.based_on_event_id || event.based_on_created_at)) ||
        event.content ||
        tags.some(
          ([name, value, marker, ...extra]) =>
            name !== (kind === 10002 ? "r" : "relay") ||
            !value ||
            !normalizeRelayEndpoint(value) ||
            extra.length ||
            (kind === 10002
              ? marker !== undefined && marker !== "read" && marker !== "write"
              : marker !== undefined)
        )
      )
        throw new Error(
          "Creating or restoring a list requires explicit consent and matching signed source evidence."
        );
    }
    templates.push({ pubkey, kind, created_at: now, content: event.content, tags });
  }
  return templates;
}

function assertPreservedTags(source: SignedEvent, tags: string[][], roles: string[]) {
  const preserved = source.tags.filter(([name, value, marker]) => {
    if (source.kind === 10002)
      return name !== "r" || !value || (marker && marker !== "read" && marker !== "write");
    return name !== "relay" || !value;
  });
  const remaining = tags.map((tag) => JSON.stringify(tag));
  for (const tag of preserved) {
    const index = remaining.indexOf(JSON.stringify(tag));
    if (index < 0)
      throw new Error("The patch would change unrelated tags in the signed configuration.");
    remaining.splice(index, 1);
  }
  if (source.kind !== 10002) return;
  for (const role of ["public_inbox", "public_outbox"]) {
    if (roles.includes(role) || (role === "public_outbox" && roles.includes("keypackage")))
      continue;
    const endpoints = (list: string[][]) =>
      roleRelaysFromTags(role, source.kind, list)
        .map((value) => normalizeRelayEndpoint(value) ?? value)
        .sort();
    if (JSON.stringify(endpoints(source.tags)) !== JSON.stringify(endpoints(tags))) {
      throw new Error("The patch would change an unselected role in the shared public list.");
    }
  }
}

export async function assertSignerAccount(
  signer: NostrSigner,
  pubkey: string,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  const current = await signer.getPublicKey().catch(() => undefined);
  signal.throwIfAborted();
  if (typeof current !== "string" || current.toLowerCase() !== pubkey) {
    throw new Error(
      "The browser signer no longer controls this account. Reconnect it before applying changes."
    );
  }
}

export async function signTemplates(
  signer: NostrSigner,
  templates: UnsignedEvent[],
  signal: AbortSignal,
  onSignature?: (index: number, total: number) => void
) {
  const signed: SignedEvent[] = [];
  for (const template of templates) {
    if (Math.floor(Date.now() / 1000) - template.created_at > 60) {
      throw new Error(
        "This review expired before signing finished. Refresh the sources and review again."
      );
    }
    await assertSignerAccount(signer, template.pubkey, signal);
    const approved = eventPayload(template);
    let value: unknown;
    try {
      onSignature?.(signed.length, templates.length);
      value = await signer.signEvent(structuredClone(template));
    } catch {
      signal.throwIfAborted();
      throw new Error("The signer declined the signature request.");
    }
    await assertSignerAccount(signer, template.pubkey, signal);
    const event = await validateSignedEvent(value);
    signal.throwIfAborted();
    const now = Math.floor(Date.now() / 1000);
    if (
      !event ||
      eventPayload(event) !== approved ||
      event.created_at > now ||
      now - event.created_at > 60
    ) {
      throw new Error(
        "The signature was invalid, expired, or the signed event differed from the reviewed event."
      );
    }
    signed.push(event);
  }
  return signed;
}
