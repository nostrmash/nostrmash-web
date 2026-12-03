"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";

import { ApiError } from "@/lib/api/errors";
import { relayManagerApi, relayManagerError } from "@/lib/api/endpoints/relay-manager";
import { applicationContract } from "@/lib/api/schemas/relay-manager";
import type {
  OptimizeRequest,
  RelayConfig,
  RelayPlan,
  RelayVerification,
  SignedEvent,
} from "@/lib/api/schemas/relay-manager";
import type { SignerConnection } from "@/lib/nostr/browser-signer";
import {
  assertPublishableEndpoints,
  assertSignerAccount,
  isBlockedDestination,
  deletesRelayEvent,
  groupSigningTemplates,
  hasUnreviewedDeletion,
  proposalEvents,
  reviewIdentity,
  sameRelayTargets,
  refreshSourceEvidence,
  relayAllowed,
  relayTargets,
  signedBlocklist,
  signTemplates,
  type SourceEvidence,
} from "@/lib/relays/manager/apply";
import { assertExactDraft } from "@/lib/relays/manager/draft";
import { exactExclusionReview } from "@/lib/relays/manager/constraints";
import { previousMemberships, storeReceipt, type HistoryEntry } from "@/lib/relays/manager/history";
import { secureSocketUrl } from "@/lib/relays/manager/identity";
import { roleRelaysFromTags } from "@/lib/relays/manager/presentation";
import {
  compareEvents,
  publishToRelay,
  retrieveRelayEvent,
  wasTransmitted,
  type PublicationReceipt,
  type RelayAuthentication,
} from "@/lib/relays/manager/protocol";

export type ConnectedSigner = SignerConnection & { pubkey: string };

type Proposal = { plan: RelayPlan; input: OptimizeRequest; evidence?: SourceEvidence };
type Targets = ReturnType<typeof relayTargets>;
type Destination = { id: string; url: string };
type Review = {
  proposal: Proposal;
  targets: Targets;
  signer: ConnectedSigner;
  expiresAt: number;
  changes: string[];
  previous: RelayPlan;
};
export type Published = {
  event: SignedEvent;
  operation: HistoryEntry["operation"];
  receipts: PublicationReceipt[];
  verification?: RelayVerification;
  exactRelays?: string[];
  previous?: HistoryEntry["previous"];
  sampled?: HistoryEntry["sampled"];
  verificationError?: string;
  sourceConflict?: boolean;
};

function failure(error: unknown) {
  if (error instanceof ApiError) return relayManagerError(error);
  return error instanceof Error ? error.message : "The relay workflow could not be completed.";
}

export function hasPublicationConflict(entry: Pick<Published, "verification" | "sourceConflict">) {
  return Boolean(
    entry.sourceConflict ||
    entry.verification?.reason === "conflict" ||
    entry.verification?.relays?.some(({ outcome }) => outcome === "conflict")
  );
}

function persisted(entry: Published): HistoryEntry {
  return {
    id: entry.event.id,
    kind: entry.event.kind,
    created_at: entry.event.created_at,
    operation: entry.operation,
    receipts: entry.receipts,
    exactRelays: entry.exactRelays,
    previous: entry.previous,
    sampled: entry.sampled,
    ...(hasPublicationConflict(entry)
      ? { verification: "conflict" as const }
      : entry.verification
        ? { verification: entry.verification.sample_verified ? "verified" : "incomplete" }
        : {}),
  };
}

function evidenceFingerprint(evidence: SourceEvidence) {
  return JSON.stringify([
    evidence.sources.map(({ id }) => id).sort(),
    evidence.deletions.map(({ id }) => id).sort(),
  ]);
}

const activityLabels = {
  idle: "",
  recommending: "Preparing recommendations…",
  validating: "Checking your draft…",
  checking: "Checking your current relay lists…",
  timestamp: "Waiting for a new relay-list timestamp…",
  signing: "Waiting for your signer…",
  signed: "Signed. Checking again before publishing…",
  publishing: "Publishing your configuration…",
  verifying: "Checking the published configuration…",
  retrying: "Checking for conflicts before retrying…",
  recovering: "Looking for the exact published event…",
} as const;

type Activity = keyof typeof activityLabels;

const changeDescriptions = {
  source: "The source version or deletion evidence changed.",
  patch: "The exact lists to be signed changed. Review the changes below.",
  destinations: "The recommended relay memberships changed.",
  blocklist: "The account’s blocklist evidence changed.",
  requirements: "The requirements or the type of update changed.",
} as const;

export function useRelayWorkflow({
  pubkey,
  owner,
  workRef,
  reload,
  onSignerLost,
}: {
  pubkey: string;
  owner?: ConnectedSigner;
  workRef: RefObject<AbortController | undefined>;
  reload: () => void;
  onSignerLost: () => void;
}) {
  const [proposal, setProposal] = useState<Proposal>();
  const [review, setReview] = useState<Review>();
  const [published, setPublished] = useState<Published[]>([]);
  const [publicationSettled, setPublicationSettled] = useState(false);
  const [observed, setObserved] = useState<{ evidence: SourceEvidence; checkedAt: number }>();
  const [retryAuthority, setRetryAuthority] = useState<{
    signer: ConnectedSigner;
    evidence: SourceEvidence;
  }>();
  const [activity, setActivity] = useState<Activity>("idle");
  const busy = activityLabels[activity];
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const ownedOperation = useRef<AbortController>(undefined);
  const completed = useRef<{ review: Review; auth: boolean; extra: Destination[] }>(undefined);

  useLayoutEffect(
    () => () => {
      ownedOperation.current?.abort();
      if (workRef.current === ownedOperation.current) workRef.current = undefined;
      completed.current = undefined;
    },
    [owner, workRef]
  );

  function invalidate() {
    setReview(undefined);
    setProposal(undefined);
    setNotice("");
    setError("");
  }

  async function run(
    next: Exclude<Activity, "idle">,
    action: (signal: AbortSignal) => Promise<void>
  ) {
    if (workRef.current && !workRef.current.signal.aborted) return;
    const controller = new AbortController();
    ownedOperation.current = controller;
    workRef.current = controller;
    setActivity(next);
    setError("");
    setNotice("");
    try {
      await action(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setError(failure(error));
    } finally {
      if (ownedOperation.current === controller) setActivity("idle");
      if (workRef.current === controller) workRef.current = undefined;
    }
  }

  async function requestPlan(body: OptimizeRequest, signal: AbortSignal) {
    const request = async (input: OptimizeRequest) => {
      if (new TextEncoder().encode(JSON.stringify(input)).length > 64 * 1024) {
        throw new Error(
          "The complete signed sources and constraints exceed the optimizer’s request limit."
        );
      }
      const plan = await relayManagerApi.optimize(input, signal);
      signal.throwIfAborted();
      if (plan.pubkey !== pubkey)
        throw new Error("The service returned a proposal for another account.");
      if (plan.constraints_satisfied) assertExactDraft(plan, input);
      return plan;
    };
    const initial = await request(body);
    const desired = exactExclusionReview(body, initial);
    return desired ? request({ ...body, desired_relays: desired }) : initial;
  }

  async function optimize(input: OptimizeRequest, keepPrevious = false) {
    await run(
      input.desired_relays || keepPrevious ? "validating" : "recommending",
      async (signal) => {
        if (!keepPrevious) invalidate();
        const plan = await requestPlan(input, signal);
        setReview(undefined);
        setProposal({ plan, input });
      }
    );
  }

  function narrow(roles: NonNullable<OptimizeRequest["roles"]>) {
    if (!proposal || !roles.length) return;
    const { desired_relays, ...input } = proposal.input;
    const requested = new Set(roles);
    const desired =
      desired_relays &&
      Object.fromEntries(
        Object.entries(desired_relays).filter(([role]) =>
          requested.has(role as (typeof roles)[number])
        )
      );
    void optimize({ ...input, roles, ...(desired ? { desired_relays: desired } : {}) }, true);
  }

  async function checkOwner(connected: ConnectedSigner, signal: AbortSignal) {
    if (!connected.isConnected()) {
      onSignerLost();
      throw new Error("The signer disconnected. Connect it again to continue.");
    }
    try {
      await assertSignerAccount(connected.signer, pubkey, signal);
    } catch (error) {
      if (!signal.aborted) onSignerLost();
      throw error;
    }
  }

  function authenticate(
    connected: ConnectedSigner,
    approved: string[],
    operation: AbortSignal
  ): RelayAuthentication {
    let queue = Promise.resolve();
    return (relay, challenge, connection) => {
      const signal = AbortSignal.any([operation, connection]);
      const pending = queue.then(async () => {
        signal.throwIfAborted();
        if (!approved.includes(relay))
          throw new Error("Relay authentication was outside the reviewed destinations.");
        await checkOwner(connected, signal);
        const [event] = await signTemplates(
          connected.signer,
          [
            {
              kind: 22242,
              pubkey,
              created_at: Math.floor(Date.now() / 1000),
              content: "",
              tags: [
                ["relay", relay],
                ["challenge", challenge],
              ],
            },
          ],
          signal
        );
        if (!event) throw new Error("The relay authentication signature was unavailable.");
        await checkOwner(connected, signal);
        return event;
      });
      queue = pending.then(
        () => undefined,
        () => undefined
      );
      return pending;
    };
  }

  async function fresh(proposed: Proposal, signal: AbortSignal, auth?: RelayAuthentication) {
    const config = await relayManagerApi.config(pubkey, signal);
    const v2 = Boolean(
      config.public_configuration ||
      proposed.plan.proposal.application_contract === applicationContract
    );
    const evidence = await refreshSourceEvidence(config, proposed.input, signal, {
      authenticate: auth,
    });
    signal.throwIfAborted();
    setObserved({ evidence, checkedAt: Date.now() });
    if (
      !v2 &&
      (evidence.deletedKinds.size ||
        config.sources.some(
          ({ kind, status }) =>
            status === "deleted" &&
            proposalEvents(proposed.plan).some((event) => event.kind === kind)
        ))
    )
      throw new Error(
        "A signed deletion prevents this replacement. Refresh the account and review again."
      );
    const body = {
      ...proposed.input,
      deletion_events: undefined,
      source_events: config.blocklist
        ? (evidence.candidates ?? evidence.sources)
        : v2
          ? evidence.sources
          : evidence.sources.filter(({ kind }) => kind !== 3),
      ...(v2 && evidence.deletions.length ? { deletion_events: evidence.deletions } : {}),
    };
    const plan = await requestPlan(body, signal);
    return {
      proposal: { evidence, plan, input: proposed.input },
      config,
    };
  }

  async function checkPublication(
    entry: Published,
    relays: string[],
    signal: AbortSignal,
    browserCopies: string[] = []
  ): Promise<Published> {
    if (!relays.length) return entry;
    const { event } = entry;
    let verification: RelayVerification | undefined;
    let verificationError: string | undefined;
    try {
      const response = await relayManagerApi.verify({ event, relays }, signal);
      if (!response.signature_valid || response.event_id !== event.id)
        throw new Error("The verification response did not identify the signed event.");
      verification = response;
    } catch (error) {
      signal.throwIfAborted();
      verificationError = failure(error);
    }

    const exact = new Set([
      ...(entry.exactRelays ?? []),
      ...browserCopies,
      ...(verification?.relays ?? []).flatMap(({ retrieved, relay_url }) => {
        const url = secureSocketUrl(relay_url);
        return retrieved && url && relays.includes(url) ? [url] : [];
      }),
    ]);
    if (!verification?.sample_verified) {
      const copies = await Promise.all(
        relays
          .filter((url) => !exact.has(url))
          .map(async (url) =>
            (await retrieveRelayEvent(url, pubkey, event.kind, event.id, signal)) ? url : undefined
          )
      );
      for (const url of copies) if (url) exact.add(url);
    }
    signal.throwIfAborted();
    const updated = {
      ...entry,
      verification,
      sampled: verification?.relays
        ? {
            at: Date.now(),
            relays: verification.relays.filter(({ relay_url }) => relays.includes(relay_url)),
          }
        : entry.sampled,
      verificationError,
      exactRelays: [...exact],
      sourceConflict: hasPublicationConflict(entry),
    };
    storeReceipt(pubkey, persisted(updated));
    return updated;
  }

  async function verify(entries: Published[], signal: AbortSignal) {
    const checked = await Promise.all(
      entries.map((entry) =>
        checkPublication(
          entry,
          entry.receipts.filter(wasTransmitted).map(({ url }) => url),
          signal
        )
      )
    );
    signal.throwIfAborted();
    setPublished(checked);
    reload();
  }

  async function publish(
    entries: Published[],
    connected: ConnectedSigner,
    signal: AbortSignal,
    auth?: RelayAuthentication,
    authTargets?: string[],
    only?: Destination
  ) {
    let results = entries;
    // Process event groups independently and bound simultaneous sockets to one group's targets.
    for (const entry of entries) {
      if (
        entry.receipts.every(({ outcome }) => outcome === "accepted") ||
        (only && only.id !== entry.event.id)
      )
        continue;
      await checkOwner(connected, signal);
      let receipts = [...entry.receipts];
      const send = async (target: PublicationReceipt) => {
        if (target.outcome === "accepted" || (only && only.url !== target.url)) return;
        signal.throwIfAborted();
        const result = await publishToRelay(
          entry.event,
          target.url,
          signal,
          authTargets && !authTargets.includes(target.url) ? undefined : auth,
          () => {
            signal.throwIfAborted();
            if (!connected.isConnected()) {
              onSignerLost();
              throw new Error("The signer disconnected. Connect it again to continue.");
            }
            receipts = receipts.map((value) =>
              value.url === target.url ? { ...value, outcome: "unknown", transmitted: true } : value
            );
            storeReceipt(pubkey, persisted({ ...entry, receipts }));
          }
        );
        signal.throwIfAborted();
        if (result.transmitted === false && wasTransmitted(target)) result.transmitted = true;
        receipts = receipts.map((value) => (value.url === result.url ? result : value));
        const updated = { ...entry, receipts };
        storeReceipt(pubkey, persisted(updated));
        setPublished((batch) =>
          batch.map((item) => (item.event.id === entry.event.id ? updated : item))
        );
      };
      await Promise.all(receipts.map(send));
      results = results.map((item) =>
        item.event.id === entry.event.id ? { ...entry, receipts } : item
      );
    }
    signal.throwIfAborted();
    setPublished(results);
    setActivity("verifying");
    await verify(results, signal);
  }

  async function apply(config: RelayConfig, options: { consent: boolean; allowAuth: boolean }) {
    if (!proposal || !owner || published.length) return;
    const initial = review?.signer === owner ? review : undefined;
    if (initial && initial.expiresAt < Date.now()) {
      setReview(undefined);
      setError("This review expired. Check the current sources and review the changes again.");
      return;
    }
    const targets = initial?.targets ?? relayTargets(config, proposal.plan);
    let signed = false;
    await run("checking", async (signal) => {
      await checkOwner(owner, signal);
      const auth = options.allowAuth
        ? authenticate(owner, [...targets.sources, ...targets.publish], signal)
        : undefined;
      const updated = await fresh(proposal, signal, auth);
      if (!updated.proposal.evidence) return;
      const evidence = updated.proposal.evidence;
      const nextTargets = relayTargets(updated.config, updated.proposal.plan);
      const before = reviewIdentity(proposal.plan);
      const latestIdentity = reviewIdentity(updated.proposal.plan);
      const changes = (Object.keys(before) as (keyof typeof before)[])
        .filter((key) => before[key] !== latestIdentity[key])
        .map((key): string => changeDescriptions[key]);
      if (!sameRelayTargets(nextTargets, targets)) {
        const beforeRoutes = Object.values(targets.byKind).flat();
        const afterRoutes = Object.values(nextTargets.byKind).flat();
        const added = [...new Set(afterRoutes.filter((url) => !beforeRoutes.includes(url)))];
        const removed = [...new Set(beforeRoutes.filter((url) => !afterRoutes.includes(url)))];
        changes.push(
          "The relays used to check or publish changed." +
            (added.length ? ` Added ${added.join(", ")}.` : "") +
            (removed.length ? ` Removed ${removed.join(", ")}.` : "")
        );
      }
      const previousEvidence = proposal.evidence;
      if (
        previousEvidence &&
        evidenceFingerprint(previousEvidence) !== evidenceFingerprint(evidence)
      ) {
        if (!changes.includes(changeDescriptions.source)) changes.push(changeDescriptions.source);
      } else if (
        !previousEvidence &&
        hasUnreviewedDeletion(proposal.plan, evidence, proposal.input.deletion_events)
      ) {
        changes.push("The relay check found signed deletions that need review.");
      }
      const needsConsent = (updated.proposal.plan.proposal.event_groups ?? []).some(
        (group) => group.operation === "creation" || group.operation === "recreation"
      );
      const exactReview = {
        proposal: updated.proposal,
        targets: nextTargets,
        signer: owner,
        expiresAt: Date.now() + 120_000,
        changes,
        previous: proposal.plan,
      };
      if (changes.length || (needsConsent && (!initial || !options.consent))) {
        setProposal(updated.proposal);
        setReview(exactReview);
        setNotice(
          changes.length
            ? "The latest relay evidence changed the proposal. Review the updated changes and apply again."
            : "The relay sample is ready. Review and authorize the new list before signing."
        );
        return;
      }
      const currentTime = Date.now();
      const currentSecond = Math.floor(currentTime / 1000);
      const waitForNextSecond = proposalEvents(updated.proposal.plan).some(
        ({ kind }) =>
          evidence.sources.some(
            (source) => source.kind === kind && source.created_at === currentSecond
          ) ||
          evidence.deletedKinds.get(kind)?.some(({ created_at }) => created_at === currentSecond)
      );
      if (waitForNextSecond) {
        setActivity("timestamp");
        await new Promise<void>((resolve) =>
          setTimeout(resolve, (currentSecond + 1) * 1000 - currentTime)
        );
        signal.throwIfAborted();
      }
      const templates = groupSigningTemplates(
        updated.proposal.plan,
        updated.proposal.input,
        evidence,
        options.consent && Boolean(initial)
      );
      if (!templates.length) {
        setNotice("The selected lists are already up to date.");
        return;
      }
      const blocked = signedBlocklist(evidence);
      for (const event of templates) {
        const routes = nextTargets.byKind[event.kind];
        if (
          !routes?.length ||
          [...routes, ...nextTargets.sources].some((url) => isBlockedDestination(url, blocked))
        )
          throw new Error("No suitable approved publication relay is available for this list.");
      }
      setActivity("signing");
      const events = await signTemplates(owner.signer, templates, signal);
      const entries: Published[] = events.map((event) => {
        const draft = proposalEvents(updated.proposal.plan).find(
          (item) => item.kind === event.kind
        );
        const previous = evidence.sources.find(
          ({ kind, id }) => kind === event.kind && id === draft?.based_on_event_id
        );
        return {
          event,
          operation: draft?.change ?? "replacement",
          receipts: nextTargets.byKind[event.kind]!.map((url) => ({ url, outcome: "not_sent" })),
          previous: previous && previousMemberships(previous),
        };
      });
      setRetryAuthority(undefined);
      signed = true;
      setPublished(entries);
      for (const entry of entries) storeReceipt(pubkey, persisted(entry));
      setActivity("signed");
      const latestConfig = await relayManagerApi.config(pubkey, signal);
      const after = await refreshSourceEvidence(latestConfig, updated.proposal.input, signal, {
        authenticate: auth,
        knownEvents: events,
      });
      const latestBlocked = signedBlocklist(after);
      for (const { event, receipts } of entries)
        assertPublishableEndpoints(
          event,
          receipts.map(({ url }) => url),
          latestBlocked
        );
      if (!sameRelayTargets(relayTargets(latestConfig, updated.proposal.plan), nextTargets)) {
        throw new Error(
          "Publication targets changed while the signer was open. Review a fresh configuration."
        );
      }
      if (evidenceFingerprint(after) !== evidenceFingerprint(evidence)) {
        throw new Error(
          "A relay list changed while the signer was open. Refresh and review a new proposal."
        );
      }
      await checkOwner(owner, signal);
      if (events.some((event) => Math.floor(Date.now() / 1000) - event.created_at > 60)) {
        throw new Error(
          "The signed review expired during the final source check. Review the proposal again."
        );
      }
      setRetryAuthority({ signer: owner, evidence });
      completed.current = { review: exactReview, auth: options.allowAuth, extra: [] };
      setActivity("publishing");
      await publish(entries, owner, signal, auth);
    });
    if (signed) setPublicationSettled(true);
  }

  function eligibleAdditionalDestinations(config: RelayConfig, entry: Published) {
    const evidence = retryAuthority?.evidence;
    const publicList =
      published.find(({ event }) => event.kind === 10002)?.event ??
      evidence?.sources.find(({ kind }) => kind === 10002);
    const blocked = evidence ? signedBlocklist(evidence) : new Set<string>();
    return publicList
      ? [
          ...new Set(
            roleRelaysFromTags("public_outbox", 10002, publicList.tags).flatMap((raw) => {
              const url = secureSocketUrl(raw);
              return url && relayAllowed(config, url) && !isBlockedDestination(url, blocked)
                ? [url]
                : [];
            })
          ),
        ].filter(
          (url) =>
            !entry.receipts.some((receipt) => new URL(receipt.url).href === new URL(url).href)
        )
      : [];
  }

  function additionalDestinations(config: RelayConfig) {
    if (!owner || retryAuthority?.signer !== owner || published.some(hasPublicationConflict))
      return {};
    return Object.fromEntries(
      published.map((entry) => [
        entry.event.id,
        entry.receipts.length < 8 && entry.receipts.some(({ outcome }) => outcome !== "accepted")
          ? eligibleAdditionalDestinations(config, entry)
          : [],
      ])
    );
  }

  async function retryPublication(addition?: Destination) {
    const previous = completed.current;
    if (!owner || !previous || previous.review.signer !== owner || !published.length) return;
    await run("retrying", async (signal) => {
      await checkOwner(owner, signal);
      const config = await relayManagerApi.config(pubkey, signal);
      const { review: approved } = previous;
      const extra = addition ? [...previous.extra, addition] : previous.extra;
      const approvedAuth = [...approved.targets.sources, ...approved.targets.publish];
      const auth = previous.auth ? authenticate(owner, approvedAuth, signal) : undefined;
      let entries = published;
      if (addition) {
        const entry = published.find(({ event }) => event.id === addition.id);
        if (!entry || !additionalDestinations(config)[entry.event.id]?.includes(addition.url))
          throw new Error("That relay is no longer an eligible additional destination.");
        entries = published.map((item) =>
          item === entry
            ? { ...item, receipts: [...item.receipts, { url: addition.url, outcome: "not_sent" }] }
            : item
        );
      }
      try {
        const latest = await refreshSourceEvidence(config, approved.proposal.input, signal, {
          authenticate: auth,
          knownEvents: [
            ...(approved.proposal.evidence?.sources ?? []),
            ...published.map(({ event }) => event),
          ],
        });
        const blocklist = signedBlocklist(latest);
        const check = relayTargets(config, approved.proposal.plan);
        const conflicting = new Set<string>();
        for (const entry of entries) {
          const pending = entry.receipts.filter(({ outcome }) => outcome !== "accepted");
          if (!pending.length) continue;
          const allowed = [
            ...(check.byKind[entry.event.kind] ?? []),
            ...extra.filter(({ id }) => id === entry.event.id).map(({ url }) => url),
          ];
          assertPublishableEndpoints(
            entry.event,
            entry.receipts.map(({ url }) => url),
            blocklist
          );
          if (pending.some(({ url }) => !allowed.includes(url)))
            throw new Error("Publication targets changed. Review a fresh configuration.");
          if (
            hasPublicationConflict(entry) ||
            latest.deletions.some((deletion) => deletesRelayEvent(entry.event, deletion)) ||
            latest.sources.some(
              (source) =>
                source.kind === entry.event.kind &&
                source.id !== entry.event.id &&
                (compareEvents(source, entry.event) < 0 ||
                  !approved.proposal.evidence?.sources.some(({ id }) => id === source.id))
            )
          )
            conflicting.add(entry.event.id);
        }
        if (conflicting.size) {
          const results = published.map((entry) =>
            conflicting.has(entry.event.id) ? { ...entry, sourceConflict: true } : entry
          );
          setPublished(results);
          for (const entry of results) storeReceipt(pubkey, persisted(entry));
          throw new Error(
            "A newer or deleted configuration was detected. Review the current configuration before retrying."
          );
        }
        const approvedSources = approved.proposal.evidence?.sources ?? [];
        const allowedIds = new Set(
          [...approvedSources, ...published.map(({ event }) => event)].map(({ id }) => id)
        );
        if (
          latest.sources.some(({ id, kind }) => kind !== 10006 && !allowedIds.has(id)) ||
          approvedSources.some(
            ({ kind }) => kind !== 10006 && !latest.sources.some((source) => source.kind === kind)
          )
        ) {
          throw new Error(
            "An account relay source changed since review. Review a fresh configuration."
          );
        }
      } catch (error) {
        signal.throwIfAborted();
        setRetryAuthority(undefined);
        completed.current = undefined;
        throw error;
      }
      await checkOwner(owner, signal);
      if (addition) {
        completed.current = { ...previous, extra };
        setPublished(entries);
        for (const entry of entries) storeReceipt(pubkey, persisted(entry));
      }
      setActivity("publishing");
      await publish(entries, owner, signal, auth, approvedAuth, addition);
    });
  }

  async function reverify() {
    if (published.length) await run("verifying", (signal) => verify(published, signal));
  }

  async function recheckHistory(entry: HistoryEntry) {
    await run("recovering", async (signal) => {
      const config = await relayManagerApi.config(pubkey, signal);
      if (config.sources.some(({ kind, requires_refresh }) => kind === 10006 && requires_refresh))
        throw new Error(
          "The account blocklist is incomplete. Refresh your configuration before rechecking."
        );
      const targets = entry.receipts
        .filter((receipt) => wasTransmitted(receipt) && relayAllowed(config, receipt.url))
        .map(({ url }) => url);
      const copies = await Promise.all(
        targets.map((url) => retrieveRelayEvent(url, pubkey, entry.kind, entry.id, signal))
      );
      const event = copies.find(Boolean);
      signal.throwIfAborted();
      if (!event)
        throw new Error(
          "The sampled relays did not return this exact signed event. Previous acknowledgements remain in your history."
        );
      const readback = await checkPublication(
        {
          event,
          receipts: entry.receipts,
          operation: entry.operation,
          exactRelays: entry.exactRelays,
          previous: entry.previous,
          sampled: entry.sampled,
          sourceConflict: entry.verification === "conflict",
        },
        targets,
        signal,
        targets.filter((_, index) => Boolean(copies[index]))
      );
      reload();
      setNotice(
        hasPublicationConflict(readback)
          ? "The exact event was found. A conflicting version has also been observed."
          : readback.verification?.sample_verified
            ? "The published event was verified in the sample."
            : "The exact event was found. Latest-version agreement remains incomplete."
      );
    });
  }

  function closePublication() {
    setPublished([]);
    setPublicationSettled(false);
    setRetryAuthority(undefined);
    completed.current = undefined;
    invalidate();
    reload();
  }

  return {
    proposal,
    observed,
    review: review?.signer === owner ? review : undefined,
    published,
    publicationSettled,
    activity,
    busy,
    error,
    notice,
    optimize,
    narrow,
    apply,
    retryPublication,
    additionalDestinations,
    canRetry: Boolean(owner && retryAuthority?.signer === owner),
    reverify,
    recheckHistory,
    closePublication,
    invalidate,
    cancel: () => {
      ownedOperation.current?.abort();
      setNotice("Cancelled. Nothing was published.");
    },
    reportError: setError,
  };
}
