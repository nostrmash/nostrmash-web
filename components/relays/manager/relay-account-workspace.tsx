"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react";

import Link from "@/components/app-link";
import { ProfileAvatar } from "@/components/explorer/profile-avatar";
import { profileLabel, truncateIdentifier } from "@/components/explorer/utils";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { getRelayManagerProfile, relayManagerApi } from "@/lib/api/endpoints/relay-manager";
import {
  optimizeRequestSchema,
  type OptimizeRequest,
  type RelayPreset,
  type RelayRole,
} from "@/lib/api/schemas/relay-manager";
import { hexToNpub } from "@/lib/nostr/nip19";
import {
  accountConfigurationState,
  projectPublicSample,
  unavailableRelayIndex,
} from "@/lib/relays/manager/account-state";
import {
  proposalEvents,
  refreshSourceEvidence,
  relayTargets,
  roleCanOptimize,
} from "@/lib/relays/manager/apply";
import { optimizationRequest, type Drafts } from "@/lib/relays/manager/constraints";
import {
  currentDraft,
  draftChanges,
  proposedDraft,
  rebaseDraft,
  type DraftRole,
} from "@/lib/relays/manager/draft";
import { receiptSources, type HistoryEntry } from "@/lib/relays/manager/history";
import {
  dateLabel,
  presets,
  roleLabel,
  roleRelaysFromTags,
} from "@/lib/relays/manager/presentation";
import {
  canReviewPlan,
  listName,
  listStatus,
  membershipChanges,
  planIssue,
  recommendationLimit,
  relayListName,
  setupAreas,
  suggestionReason,
  withCheckedSources,
} from "@/lib/relays/manager/setup";

import { ConstraintsForm } from "./constraints-form";
import { RoleRankings } from "./relay-candidates";
import { Configuration } from "./relay-configuration";
import { RelayDraftEditor, type Editor } from "./relay-draft-editor";
import { PublicationHistory, PublicationResults } from "./relay-publication";
import {
  Addresses,
  ChangeAddresses,
  ProposalEvidence,
  ReviewDifference,
  SetupStatus,
  SourceDetails,
  TechnicalDetails,
  actionWidth,
  setupHeading,
  setupPanel,
} from "./relay-setup-views";
import { useRelayData } from "./use-relay-data";
import {
  requestRelayPlan,
  useRelayWorkflow,
  type ConnectedSigner,
  type Proposal,
} from "./use-relay-workflow";

type View = "overview" | "suggestion" | "review" | "addresses" | "editor" | "other" | "history";
type Roles = NonNullable<OptimizeRequest["roles"]>;
type Choices = Record<number, boolean>;
const emptyConstraints: Drafts = { global: {}, byRole: {} };
const secondaryViews = [
  ["addresses", "Current relays"],
  ["editor", "Edit relays"],
  ["other", "Other lists"],
  ["history", "History"],
] as const;
const labels = {
  published: "Published",
  legacy: "Older list found",
  empty: "Published · empty",
  absent: "No list found",
  uncertain: "Couldn’t confirm",
  deleted: "Previously removed",
};
const checkbox =
  "accent-accent size-4 shrink-0 focus-visible:ring-2 focus-visible:ring-accent-soft";

export function AccountWorkspace({
  pubkey,
  owner,
  roles,
  rolesError,
  retryRoles,
  workRef,
  onSignerLost,
  relay,
  connectSigner,
  remoteSigner,
  signerBusy,
  connectedPubkey,
  disconnectSigner,
  signerError,
  inspectSigner,
  accountControls,
}: {
  pubkey: string;
  owner?: ConnectedSigner;
  roles: RelayRole[];
  rolesError?: string;
  retryRoles: () => void;
  workRef: RefObject<AbortController | undefined>;
  onSignerLost: () => void;
  relay?: string;
  connectSigner: () => void;
  remoteSigner: ReactNode;
  signerBusy: boolean;
  connectedPubkey?: string;
  disconnectSigner: () => void;
  signerError: string;
  inspectSigner?: () => void;
  accountControls: ReactNode;
}) {
  const [view, setView] = useState<View>("overview");
  const [revision, setRevision] = useState(0);
  const [step, setStep] = useState(0);
  const [choices, setChoices] = useState<Choices>({});
  const [reviewFrom, setReviewFrom] = useState<View>("overview");
  const [editorSeed, setEditorSeed] = useState<Editor>();
  const [editorRevision, setEditorRevision] = useState(0);
  const [preset, setPreset] = useState<RelayPreset>("balanced");
  const [specialistRoles, setSpecialistRoles] = useState<Roles>([]);
  const [drafts, setDrafts] = useState<Drafts>(emptyConstraints);
  const [consentFor, setConsentFor] = useState<Proposal>();
  const [authFor, setAuthFor] = useState<string>();
  const heading = useRef<HTMLHeadingElement>(null);
  const focusNext = useRef(false);
  const emptyIndex = useMemo(() => unavailableRelayIndex(pubkey), [pubkey]);
  const loadConfig = useCallback(
    (signal: AbortSignal) => relayManagerApi.config(pubkey, signal),
    [pubkey]
  );
  const loadProfile = useCallback(
    (signal: AbortSignal) => getRelayManagerProfile(pubkey, signal),
    [pubkey]
  );
  const index = useRelayData(loadConfig, revision);
  const profile = useRelayData(loadProfile);
  const config = index.error ? emptyIndex : (index.data ?? emptyIndex);
  const reload = () => setRevision((value) => value + 1);
  const workflow = useRelayWorkflow({ pubkey, owner, workRef, reload, onSignerLost });
  const { proposal, busy } = workflow;
  const hasOutcome = workflow.published.length > 0;
  const loadSample = useCallback(
    async (signal: AbortSignal) => {
      const receipts = receiptSources(pubkey);
      const evidence = await refreshSourceEvidence(config, { pubkey }, signal, {
        inspectPublic: true,
        receiptSources: receipts,
      });
      return {
        evidence,
        receipts,
        checkedAt: Date.now(),
        config: projectPublicSample(config, evidence),
      };
    },
    [config, pubkey]
  );
  const sample = useRelayData(index.loading ? undefined : loadSample, revision);
  const snapshot = sample.loading || sample.error ? undefined : sample.data;
  const current = snapshot?.config ?? config;
  const evidence = snapshot?.evidence;
  const areas = useMemo(
    () =>
      setupAreas.map((area) => ({
        ...area,
        status: listStatus(current, evidence, area),
      })),
    [current, evidence]
  );
  const loadSuggestions = useCallback(
    async (signal: AbortSignal) => {
      if (!snapshot || snapshot.evidence.unresolvedKinds?.has(10006)) return;
      const eligible = areas.filter(
        ({ status }) =>
          status !== "uncertain" &&
          status !== "deleted" &&
          (config.public_configuration || !["absent", "legacy"].includes(status))
      );
      if (!eligible.length) return;
      const input = withCheckedSources(
        optimizationRequest(
          pubkey,
          eligible.flatMap(({ roles }) => roles),
          "balanced",
          emptyConstraints,
          eligible.some(({ status }) => status === "absent" || status === "legacy"),
          false
        ),
        config,
        snapshot.evidence
      );
      return {
        input,
        plan: await requestRelayPlan(input, signal),
        config,
        evidence: snapshot.evidence,
        checkedAt: snapshot.checkedAt,
      };
    },
    [areas, config, pubkey, snapshot]
  );
  const auto = useRelayData(
    !hasOutcome && !index.error && snapshot ? loadSuggestions : undefined,
    revision
  );
  const preview = auto.loading || auto.error ? undefined : auto.data;
  const checking = index.loading || sample.loading || auto.loading;
  const automaticEvents = preview ? proposalEvents(preview.plan) : [];
  const suggestions = areas
    .flatMap((area) => {
      const event = automaticEvents.find(({ kind }) => kind === area.kind);
      const group = preview?.plan.proposal.event_groups?.find(
        ({ coordinate }) => coordinate.kind === area.kind
      );
      if (
        !event?.proposal_safe ||
        (group &&
          (!group.structurally_valid ||
            !group.constraints_satisfied ||
            group.blocking_reasons?.length ||
            !["ready_for_source_check", "owner_review_required"].includes(group.status)))
      )
        return [];
      if (!group && (!preview?.plan.proposal.ready_to_sign || !preview.plan.constraints_satisfied))
        return [];
      const changes = membershipChanges(event, current, evidence);
      if (
        (!changes.some(({ added, removed }) => added.length || removed.length) &&
          event.change !== "creation") ||
        (event.change === "creation" && !changes.some(({ proposed }) => proposed.length))
      )
        return [];
      return [{ ...area, event }];
    })
    .sort(
      (a, b) =>
        Number(b.status === "absent" && b.kind !== 10007) -
        Number(a.status === "absent" && a.kind !== 10007)
    );
  const guided = suggestions[step];
  const canValidate = Boolean(
    !checking &&
    !index.error &&
    evidence &&
    evidence.completeHosts >= 2 &&
    !evidence.unresolvedKinds?.has(10006)
  );
  const canPrepareDraft = !index.loading && !sample.loading && !index.error && Boolean(index.data);
  const observed =
    workflow.observed && (!snapshot || workflow.observed.checkedAt > snapshot.checkedAt)
      ? workflow.observed.evidence
      : evidence;
  const displayConfig =
    observed && observed !== evidence ? projectPublicSample(config, observed) : current;
  const identity = profile.data ?? { pubkey };
  const displayName = profile.data ? profileLabel(identity) : "Public account";
  const npub = hexToNpub(pubkey) ?? pubkey;

  const mode = hasOutcome ? (view === "history" ? "history" : "outcome") : view;
  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    heading.current?.focus();
  }, [mode, step, editorRevision]);

  function navigate(next: View) {
    if (busy) return;
    focusNext.current = true;
    setView(next);
  }

  function goOverview() {
    workflow.invalidate();
    navigate("overview");
  }

  function refresh() {
    if (busy) return;
    if (!hasOutcome) {
      workflow.invalidate();
      setStep(0);
      setChoices({});
      if (view === "suggestion" || view === "review") navigate("overview");
    }
    reload();
  }

  function openReview(selected: typeof suggestions, from: View) {
    if (!preview || !selected.length) return;
    const roles = selected.flatMap((area) => area.roles);
    const sameScope =
      preview.input.roles?.length === roles.length &&
      roles.every((role) => preview.input.roles?.includes(role));
    setReviewFrom(from);
    navigate("review");
    if (sameScope && canReviewPlan(preview.plan)) {
      workflow.showProposal(preview);
      return;
    }
    const input = optimizationRequest(
      pubkey,
      roles,
      "balanced",
      emptyConstraints,
      selected.some(({ event }) => event.change === "creation"),
      false
    );
    const desired_relays = Object.fromEntries(
      selected.flatMap(({ event, roles }) =>
        roles.map((role) => [role, roleRelaysFromTags(role, event.kind, event.tags ?? [])])
      )
    );
    workflow.invalidate();
    void workflow.optimize(withCheckedSources({ ...input, desired_relays }, config, evidence), {
      config,
      evidence,
    });
  }

  function startSuggestions() {
    if (suggestions.length === 1) openReview(suggestions, "overview");
    else navigate("suggestion");
  }

  function vote(include: boolean) {
    if (!guided) return;
    const next = { ...choices, [guided.kind]: include };
    setChoices(next);
    if (step < suggestions.length - 1) {
      focusNext.current = true;
      setStep(step + 1);
      return;
    }
    const selected = suggestions.filter(({ kind }) => next[kind]);
    if (selected.length) openReview(selected, "suggestion");
    else goOverview();
  }

  function backFromReview() {
    workflow.invalidate();
    navigate(reviewFrom);
  }

  function restorePrevious(entry: HistoryEntry) {
    if (!entry.previous || busy || hasOutcome) return;
    const base = currentDraft(displayConfig);
    const restoreRoles = Object.keys(entry.previous.relays) as DraftRole[];
    if (!restoreRoles.length) return;
    workflow.invalidate();
    setEditorSeed({
      base,
      draft: { ...base, ...entry.previous.relays },
      pinned: [],
      excluded: [],
      restoreRoles,
    });
    setEditorRevision((value) => value + 1);
    navigate("editor");
  }

  function previewDraft(editor: Editor) {
    if (!canPrepareDraft) return;
    try {
      const base = currentDraft(current);
      const draft = rebaseDraft(editor.base, editor.draft, base);
      for (const role of editor.restoreRoles ?? []) draft[role] = editor.draft[role];
      const roles = draftChanges(draft, current);
      const affected = areas.filter((area) =>
        area.roles.some((role) => roles.includes(role as DraftRole))
      );
      const confirmed = canValidate && affected.every(({ status }) => status !== "uncertain");
      if (
        !confirmed &&
        affected.some(
          ({ roles }) =>
            !roles.some((role) =>
              config.account.roles.some((entry) => entry.role === role && entry.event_id)
            )
        )
      ) {
        throw new Error("Refresh the account to confirm this list before reviewing the draft.");
      }
      const state = accountConfigurationState(current);
      const request = optimizationRequest(
        pubkey,
        roles,
        "balanced",
        emptyConstraints,
        confirmed &&
          (state.scope === "creation" || affected.some(({ status }) => status === "absent")),
        confirmed &&
          (state.scope === "recreation" || affected.some(({ status }) => status === "deleted"))
      );
      const desired_relays = Object.fromEntries(roles.map((role) => [role, draft[role]]));
      const by_role = Object.fromEntries(
        roles.map((role) => [
          role,
          {
            ...(editor.restoreRoles?.includes(role)
              ? { min: 0, max: Math.max(1, draft[role].length) }
              : {}),
            ...(editor.pinned.length
              ? { pinned: editor.pinned.filter((url) => draft[role].includes(url)) }
              : {}),
            ...(editor.excluded.length ? { excluded: editor.excluded } : {}),
          },
        ])
      );
      const input = optimizeRequestSchema.parse({
        ...request,
        constraints: { ...request.constraints, by_role },
        desired_relays,
      });
      setEditorSeed({ ...editor, draft, base });
      setReviewFrom("editor");
      navigate("review");
      const checked = confirmed ? evidence : undefined;
      void workflow.optimize(withCheckedSources(input, config, checked), {
        config,
        evidence: checked,
      });
    } catch (error) {
      workflow.reportError(
        error instanceof Error ? error.message : "The draft could not be validated."
      );
    }
  }

  function previewSpecialist(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canValidate || !specialistRoles.length) return;
    try {
      const allowCreate =
        !specialistRoles.includes("favorite") &&
        areas.some(
          ({ status, roles }) =>
            (status === "absent" || status === "legacy") &&
            roles.some((role) => specialistRoles.includes(role))
        );
      const input = optimizationRequest(
        pubkey,
        specialistRoles,
        preset,
        drafts,
        allowCreate,
        false
      );
      setReviewFrom("other");
      navigate("review");
      void workflow.optimize(input, { config, evidence }, true);
    } catch (error) {
      workflow.reportError(
        error instanceof Error ? error.message : "This list could not be reviewed."
      );
    }
  }

  const uncertain =
    areas.some(({ status }) => status === "uncertain") ||
    Boolean(index.error || sample.error || auto.error || evidence?.unresolvedKinds?.has(10006));
  const skippedAll =
    suggestions.length > 0 && suggestions.every(({ kind }) => choices[kind] === false);
  const top = skippedAll ? undefined : suggestions[0];
  const commonDetails = (
    <SourceDetails
      config={config}
      evidence={evidence}
      checkedAt={snapshot?.checkedAt}
      receipts={snapshot?.receipts ?? []}
      indexAvailable={!index.error && Boolean(index.data)}
    />
  );
  const currentEvents = proposal ? proposalEvents(proposal.plan) : [];
  const needsSourceCheck = Boolean(proposal && !proposal.evidence && currentEvents.length);
  const signingReady = Boolean(proposal && canReviewPlan(proposal.plan) && !needsSourceCheck);
  const targets = proposal
    ? (workflow.review?.targets ?? relayTargets(proposal.config, proposal.plan))
    : undefined;
  const authFingerprint = targets ? JSON.stringify(targets) : undefined;
  const authConsent = authFor !== undefined && authFor === authFingerprint;
  const needsConsent = currentEvents.some(
    ({ change }) => change === "creation" || change === "recreation"
  );
  const consent = consentFor !== undefined && consentFor === proposal;
  const groups = proposal?.plan.proposal.event_groups ?? [];
  const eligible = groups.filter(
    ({ event, status, structurally_valid, constraints_satisfied, blocking_reasons }) =>
      event?.proposal_safe &&
      structurally_valid &&
      constraints_satisfied &&
      !blocking_reasons?.length &&
      ["ready_for_source_check", "owner_review_required"].includes(status)
  );
  const rejected = groups.filter(
    (group) => group.status !== "unchanged" && !eligible.includes(group)
  );
  const signLabel =
    currentEvents.length === 1
      ? `Sign and publish ${relayListName(currentEvents[0]!.kind)}`
      : `Sign and publish ${currentEvents.length} relay lists`;
  const previousReview = workflow.previousReview;
  const feedback = (
    <>
      {busy || workflow.notice ? (
        <p role="status" className="text-ink-soft text-sm">
          {busy || workflow.notice}
        </p>
      ) : null}
      {workflow.error ? (
        <p role="alert" className="border-edge text-ink-soft rounded-xl border p-3 text-sm">
          {workflow.error}
        </p>
      ) : null}
    </>
  );
  const signerControls = (
    <div className="space-y-2 text-sm">
      {connectedPubkey && !owner ? (
        <p className="text-ink-muted">
          Your signer is connected to a different account.{" "}
          <Button size="sm" variant="ghost" onClick={inspectSigner}>
            Inspect signer account
          </Button>
        </p>
      ) : null}
      {connectedPubkey ? (
        <Button size="sm" variant="secondary" onClick={disconnectSigner}>
          Disconnect signer
        </Button>
      ) : null}
      {signerError ? (
        <p role="alert" className="text-ink-muted">
          {signerError}
        </p>
      ) : null}
      {remoteSigner}
    </div>
  );

  return (
    <div className="space-y-4 sm:space-y-5">
      <header className="border-edge flex min-w-0 items-center justify-between gap-2 border-b pb-3 sm:pb-4">
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <ProfileAvatar
            profile={identity}
            size={40}
            alt=""
            className="border-edge size-9 shrink-0 rounded-full border sm:size-10"
          />
          <div className="min-w-0">
            <p className="text-ink truncate text-sm font-semibold">{displayName}</p>
            <Link
              className="text-link focus-visible:ring-accent-soft rounded-sm font-mono text-[0.7rem] underline-offset-2 hover:underline focus-visible:ring-2"
              title={npub}
              href={`/profiles/${npub}`}
            >
              {truncateIdentifier(npub, "npub")}
            </Link>
          </div>
        </div>
        <Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={refresh}>
          Refresh
        </Button>
      </header>

      {mode === "overview" ? (
        <>
          <section
            aria-labelledby="relay-setup-title"
            className={`${setupPanel} space-y-4 sm:space-y-5`}
          >
            <div className="space-y-1.5" role="status">
              <h2 id="relay-setup-title" ref={heading} tabIndex={-1} className={setupHeading}>
                {checking
                  ? "Checking your relay lists"
                  : top
                    ? suggestions.length === 1
                      ? "One change to review"
                      : "Your setup has suggestions"
                    : skippedAll
                      ? "No changes selected"
                      : uncertain
                        ? "Some lists couldn’t be confirmed"
                        : "No changes suggested"}
              </h2>
              <p className="text-ink-muted max-w-lg text-sm leading-6">
                {checking
                  ? "Reading public relay lists and checking for useful changes."
                  : top
                    ? "Review what would change before you decide to publish."
                    : skippedAll
                      ? "Your relay lists stay as they are."
                      : uncertain
                        ? "Refresh to check again, or open the details to see what the check found."
                        : "The sampled relay lists show nothing you need to change."}
              </p>
            </div>
            <ul
              aria-label="Relay setup by purpose"
              className="border-edge divide-edge divide-y rounded-xl border"
            >
              {areas.map((area) => {
                const suggested =
                  !checking && !skippedAll && suggestions.some(({ kind }) => kind === area.kind);
                const optional =
                  area.kind === 10007 && ["absent", "empty"].includes(area.status) && !index.error;
                const status = index.error && area.status === "absent" ? "uncertain" : area.status;
                const label = checking
                  ? "Checking"
                  : suggested
                    ? "Suggestion available"
                    : optional
                      ? "Optional, not set up"
                      : labels[status];
                return (
                  <li
                    key={area.kind}
                    className="flex items-center justify-between gap-2 px-3 py-2.5 sm:px-4"
                  >
                    <span className="text-ink text-sm font-medium">{area.label}</span>
                    <SetupStatus
                      tone={
                        suggested
                          ? "warning"
                          : !checking && status === "published"
                            ? "success"
                            : "neutral"
                      }
                    >
                      {label}
                    </SetupStatus>
                  </li>
                );
              })}
            </ul>
            {top && !checking ? (
              <div className="bg-surface-raised border-edge flex flex-col gap-3 rounded-xl border p-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-5 sm:p-4">
                <div className="min-w-0 space-y-1">
                  <h3 className="text-ink text-sm font-semibold">{top.title}</h3>
                  <p className="text-ink-muted text-xs leading-5 sm:text-sm">{top.benefit}</p>
                </div>
                <Button className={actionWidth} onClick={startSuggestions}>
                  {suggestions.length === 1
                    ? `Review ${relayListName(top.kind)}`
                    : `Review ${suggestions.length} suggestions`}
                </Button>
              </div>
            ) : null}
          </section>
          <div className="space-y-2">
            {snapshot && !checking ? (
              <p className="text-ink-muted px-1 text-xs">
                Checked {dateLabel(snapshot.checkedAt / 1000)} ·{" "}
                {index.error ? "Index unavailable" : "Signed relay sample and NostrMash index"}
              </p>
            ) : null}
            {auto.error ? (
              <p className="text-ink-muted px-1 text-xs">
                The recommendation check could not finish. Refresh to try again.
              </p>
            ) : null}
            {skippedAll ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setStep(0);
                  navigate("suggestion");
                }}
              >
                Review skipped suggestions
              </Button>
            ) : null}
            <TechnicalDetails>{commonDetails}</TechnicalDetails>
          </div>
        </>
      ) : null}

      {mode === "suggestion" && guided && preview ? (
        <section className={`${setupPanel} space-y-4 sm:space-y-5`}>
          <div className="flex flex-wrap items-center justify-between gap-1">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                if (step === 0) goOverview();
                else {
                  focusNext.current = true;
                  setStep(step - 1);
                }
              }}
            >
              ← Back
            </Button>
            <p className="text-ink-muted text-xs">
              {step + 1} of {suggestions.length} suggestions
            </p>
          </div>
          <div className="space-y-2">
            <h2 ref={heading} tabIndex={-1} className={setupHeading}>
              {guided.title}
            </h2>
            <p className="text-ink-muted text-sm leading-6">
              {guided.benefit} {recommendationLimit(guided.kind)}
            </p>
          </div>
          <p className="text-ink-muted text-sm">{suggestionReason(preview.plan, guided.kind)}</p>
          <ChangeAddresses
            compare
            event={guided.event}
            config={current}
            evidence={evidence}
            plan={preview.plan}
          />
          <p className="text-ink-muted text-xs">
            Including a change saves it for review. Signing comes later.
          </p>
          {choices[guided.kind] !== undefined ? (
            <p className="text-ink-soft text-xs">
              Your choice: {choices[guided.kind] ? "Included" : "Skipped"}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button className={actionWidth} onClick={() => vote(true)}>
              Include {guided.label.toLowerCase()} change
            </Button>
            <Button variant="ghost" onClick={() => vote(false)}>
              Skip this change
            </Button>
          </div>
          <TechnicalDetails>
            <ProposalEvidence plan={preview.plan} kind={guided.kind} />
          </TechnicalDetails>
        </section>
      ) : null}

      {mode === "review" ? (
        <section
          className={`${setupPanel} space-y-4 sm:space-y-5`}
          aria-labelledby="relay-review-title"
        >
          <div className="space-y-2">
            <Button
              className="min-h-8 px-0 sm:min-h-9"
              size="sm"
              variant="ghost"
              disabled={Boolean(busy)}
              onClick={backFromReview}
            >
              ← Back
            </Button>
            <h2 id="relay-review-title" ref={heading} tabIndex={-1} className={setupHeading}>
              {currentEvents.length === 1
                ? `Review ${relayListName(currentEvents[0]!.kind)}`
                : "Review relay changes"}
            </h2>
            {currentEvents.length ? (
              <p className="text-ink-muted text-sm">
                {currentEvents.length === 1
                  ? "Your signer will approve one relay list."
                  : `Your signer will ask you to approve each of these ${currentEvents.length} relay lists in turn.`}
              </p>
            ) : null}
          </div>
          {previousReview && proposal ? (
            <div className="border-warning/30 bg-warning-soft space-y-2 rounded-xl border p-3 text-sm">
              <p className="text-warning-ink font-semibold">What changed during the final check</p>
              <ReviewDifference before={previousReview} after={{ proposal, targets: targets! }} />
            </div>
          ) : null}
          {currentEvents.map((event) => (
            <article
              key={event.kind}
              className="border-edge space-y-2 rounded-xl border p-3 sm:p-4"
            >
              <h3 className="text-ink font-semibold">{listName(event.kind)}</h3>
              <ChangeAddresses
                event={event}
                config={proposal!.config}
                evidence={proposal!.evidence}
              />
              {event.change === "creation" || event.change === "recreation" ? (
                <p className="text-ink-muted text-xs">
                  {event.change === "recreation"
                    ? "Creates a new version of a previously removed list."
                    : event.kind === 10002 &&
                        proposal?.evidence?.sources.some(({ kind }) => kind === 3)
                      ? "Publishes a Posts list that takes precedence over older relay settings and preserves your follows."
                      : "Publishes this list for the first time in the checked sources."}
                </p>
              ) : null}
              {event.kind === 10050 || event.kind === 10007 ? (
                <p className="text-ink-muted text-xs leading-5">
                  {recommendationLimit(event.kind)}
                </p>
              ) : null}
              {event.kind === 10002 &&
              membershipChanges(event, proposal!.config, proposal!.evidence).some(
                ({ role, added, removed }) =>
                  role === "public_outbox" && (added.length || removed.length)
              ) ? (
                <p className="text-ink-muted text-xs leading-5">
                  Apps that use your public posting relays to discover Marmot keys may also see this
                  change.
                </p>
              ) : null}
            </article>
          ))}
          {rejected.map((group) => (
            <div
              key={group.coordinate.kind}
              className="border-warning/30 rounded-xl border p-3 text-sm"
            >
              <h3 className="font-semibold">{listName(group.coordinate.kind)}</h3>
              <p className="text-ink-muted">
                {planIssue(proposal!.plan, group.coordinate.kind) ??
                  "This list did not meet its publication requirements."}
              </p>
            </div>
          ))}
          {proposal && !signingReady && !needsSourceCheck && !rejected.length ? (
            <p className="text-ink-muted text-sm">
              {planIssue(proposal.plan) ??
                (currentEvents.length
                  ? "The service could not validate the current review. Refresh or revise these lists."
                  : "The checked configuration has no changes to publish.")}
            </p>
          ) : null}
          {needsSourceCheck ? (
            <p className="text-ink-muted text-sm">
              These draft addresses are based on the index. Check the signed list before approving
              this change.
            </p>
          ) : null}
          {feedback}
          {signingReady && owner && needsConsent ? (
            <label className="text-ink-soft flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className={`${checkbox} mt-0.5`}
                checked={consent}
                disabled={Boolean(busy)}
                onChange={(event) => setConsentFor(event.target.checked ? proposal : undefined)}
              />
              I authorize creating or restoring the relay lists shown above after the final relay
              check.
            </label>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {signingReady && owner && proposal ? (
              <Button
                className={actionWidth}
                disabled={Boolean(busy) || (needsConsent && !consent) || signerBusy}
                onClick={() =>
                  void workflow.apply(proposal.config, { consent, allowAuth: authConsent })
                }
              >
                {signLabel}
              </Button>
            ) : needsSourceCheck && owner && proposal ? (
              <Button
                className={actionWidth}
                disabled={Boolean(busy)}
                onClick={() =>
                  void workflow.apply(proposal.config, {
                    consent: false,
                    allowAuth: authConsent,
                    checkOnly: true,
                  })
                }
              >
                Check sources for this draft
              </Button>
            ) : (signingReady || needsSourceCheck) && !connectedPubkey ? (
              <Button
                className={actionWidth}
                disabled={signerBusy || Boolean(busy)}
                onClick={connectSigner}
              >
                {signerBusy ? "Connecting…" : "Connect this account’s signer"}
              </Button>
            ) : rejected.length > 0 && eligible.length > 0 ? (
              <Button
                className={actionWidth}
                disabled={Boolean(busy)}
                onClick={() =>
                  workflow.narrow(eligible.flatMap(({ requested_roles }) => requested_roles))
                }
              >
                Review eligible lists
              </Button>
            ) : null}
            {proposal && currentEvents.length && !busy ? (
              <Button
                variant="ghost"
                onClick={() => {
                  const base = currentDraft(displayConfig);
                  setEditorSeed({
                    base,
                    draft: proposedDraft(proposal.plan, displayConfig),
                    pinned: [],
                    excluded: [],
                  });
                  setEditorRevision((value) => value + 1);
                  workflow.invalidate();
                  navigate("editor");
                }}
              >
                Edit relays
              </Button>
            ) : null}
          </div>
          {currentEvents.length &&
          setupAreas.some(({ kind }) => !currentEvents.some((event) => event.kind === kind)) ? (
            <p className="text-ink-muted text-xs">
              Unchanged ·{" "}
              {setupAreas
                .filter(({ kind }) => !currentEvents.some((event) => event.kind === kind))
                .map(({ label }) => label)
                .join(", ")}
              .
            </p>
          ) : null}
          {!owner ? signerControls : null}
          {proposal && targets ? (
            <TechnicalDetails>
              <div className="space-y-4">
                <ProposalEvidence plan={proposal.plan} previous={previousReview?.proposal.plan} />
                {proposal.evidence ? (
                  <div className="space-y-1 text-xs">
                    <p className="text-ink-muted">
                      Source check {dateLabel(proposal.checkedAt / 1000)} ·{" "}
                      {proposal.evidence.completeHosts} relay hosts completed both queries.
                    </p>
                    {proposal.evidence.sources.map(({ kind, id, created_at }) => (
                      <p key={id} className="text-ink-muted break-all">
                        Kind {kind} · {dateLabel(created_at)} · {id}
                      </p>
                    ))}
                    {proposal.evidence.deletions.map(({ id, created_at }) => (
                      <p key={id} className="text-ink-muted break-all">
                        Signed deletion · {dateLabel(created_at)} · {id}
                      </p>
                    ))}
                  </div>
                ) : null}
                <div className="space-y-2">
                  <p className="text-ink-soft text-sm font-medium">
                    Relays approved for source checks
                  </p>
                  <Addresses urls={targets.sources} />
                  {Object.entries(targets.byKind).map(([kind, urls]) => (
                    <div key={kind}>
                      <p className="text-ink-soft text-sm font-medium">
                        {listName(Number(kind))} publication destinations
                      </p>
                      <Addresses urls={urls} />
                    </div>
                  ))}
                </div>
                {owner && (signingReady || needsSourceCheck) ? (
                  <label className="text-ink-soft flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className={`${checkbox} mt-0.5`}
                      checked={authConsent}
                      disabled={Boolean(busy)}
                      onChange={(event) =>
                        setAuthFor(event.target.checked ? authFingerprint : undefined)
                      }
                    />
                    Allow my signer to authenticate on these relays when requested. This shares my
                    public key with the relay.
                  </label>
                ) : null}
              </div>
            </TechnicalDetails>
          ) : null}
        </section>
      ) : null}

      {mode === "outcome" ? (
        <section className={`${setupPanel} space-y-4`} aria-label="Publication outcome">
          <PublicationResults
            entries={workflow.published}
            config={config}
            canRetry={workflow.canRetry}
            additional={workflow.additionalDestinations(config)}
            busy={Boolean(busy)}
            retry={() => void workflow.retryPublication()}
            addDestination={(id, url) => void workflow.retryPublication({ id, url })}
            verify={workflow.reverify}
            close={() => {
              setView("overview");
              workflow.closePublication();
            }}
            feedback={feedback}
          />
        </section>
      ) : null}

      {mode === "addresses" ? (
        <section className={`${setupPanel} space-y-4`}>
          <h2 ref={heading} tabIndex={-1} className={setupHeading}>
            Current relay addresses
          </h2>
          <p className="text-ink-muted text-sm">
            Lists from the signed check, with indexed addresses shown where a list couldn’t be
            confirmed.
          </p>
          {areas.map(({ kind, roles, label, status }) => (
            <div key={kind} className="border-edge space-y-2 border-b pb-3">
              <h3 className="text-ink font-semibold">{label}</h3>
              {status === "uncertain" ? <SetupStatus>Couldn’t confirm</SetupStatus> : null}
              {roles.map((role) => (
                <div key={role} className="space-y-1">
                  {roles.length > 1 ? (
                    <p className="text-ink-muted text-xs">{roleLabel(role)}</p>
                  ) : null}
                  <Addresses
                    urls={
                      displayConfig.account.roles
                        .find((entry) => entry.role === role)
                        ?.relays.map(({ url }) => url) ?? []
                    }
                  />
                </div>
              ))}
            </div>
          ))}
          <TechnicalDetails>{commonDetails}</TechnicalDetails>
        </section>
      ) : null}

      {mode === "editor" ? (
        <section className={`${setupPanel} space-y-4`}>
          <h2 ref={heading} tabIndex={-1} className={setupHeading}>
            Edit relay addresses
          </h2>
          {index.error ? (
            <p className="text-ink-muted text-sm">
              The relay index is unavailable. You can edit a draft while the connection recovers.
            </p>
          ) : null}
          {feedback}
          <RelayDraftEditor
            key={editorRevision}
            config={displayConfig}
            seed={editorSeed}
            busy={Boolean(busy)}
            canValidate={canPrepareDraft}
            onEdit={setEditorSeed}
            onPreview={previewDraft}
          />
        </section>
      ) : null}

      {mode === "other" ? (
        <section className={`${setupPanel} space-y-4`}>
          <h2 ref={heading} tabIndex={-1} className={setupHeading}>
            Other lists and settings
          </h2>
          <p className="text-ink-muted text-sm">
            Choose the lists you want to review and set any constraints for this preview.
          </p>
          {rolesError ? (
            <Button size="sm" variant="secondary" onClick={retryRoles}>
              Retry loading list types
            </Button>
          ) : null}
          {feedback}
          <form onSubmit={previewSpecialist} className="space-y-4">
            <fieldset disabled={Boolean(busy)} className="grid gap-2 sm:grid-cols-2">
              <legend className="text-ink-soft mb-2 text-sm font-medium">Lists to review</legend>
              {roles
                .filter(({ role }) => roleCanOptimize(role))
                .map(({ role }) => (
                  <label key={role} className="text-ink-soft flex items-center gap-2 py-1 text-sm">
                    <input
                      type="checkbox"
                      className={checkbox}
                      checked={specialistRoles.includes(role as Roles[number])}
                      onChange={(event) =>
                        setSpecialistRoles(
                          event.target.checked
                            ? [...specialistRoles, role as Roles[number]]
                            : specialistRoles.filter((value) => value !== role)
                        )
                      }
                    />
                    {roleLabel(role)}
                  </label>
                ))}
            </fieldset>
            <label className="text-ink-soft block space-y-1 text-sm">
              <span>Strategy</span>
              <select
                value={preset}
                onChange={(event) => setPreset(event.target.value as RelayPreset)}
                className="border-edge bg-surface-sunken block min-h-11 w-full rounded-lg border px-3 sm:max-w-xs"
              >
                {Object.entries(presets).map(([key, { label }]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <ConstraintsForm
              roles={roles.filter(({ role }) => specialistRoles.includes(role as Roles[number]))}
              preset={preset}
              drafts={drafts}
              onChange={setDrafts}
            />
            <Button
              className={actionWidth}
              type="submit"
              disabled={!canValidate || !specialistRoles.length || Boolean(busy)}
            >
              Preview selected lists
            </Button>
          </form>
          <TechnicalDetails>
            <div className="space-y-4">
              <Configuration config={displayConfig} roles={roles} drafts={drafts} />
              <RoleRankings roles={roles} relay={relay} />
            </div>
          </TechnicalDetails>
        </section>
      ) : null}

      {mode === "history" ? (
        <section className={`${setupPanel} space-y-4`}>
          <h2 ref={heading} tabIndex={-1} className={setupHeading}>
            Publication history
          </h2>
          <p className="text-ink-muted text-sm">Receipts saved for this account in this browser.</p>
          {feedback}
          <PublicationHistory
            inline
            pubkey={pubkey}
            busy={Boolean(busy)}
            recheck={workflow.recheckHistory}
            restore={!hasOutcome ? restorePrevious : undefined}
          />
          {hasOutcome ? (
            <Button
              variant="secondary"
              onClick={() => setView("overview")}
              disabled={Boolean(busy)}
            >
              Back to publication outcome
            </Button>
          ) : null}
        </section>
      ) : null}

      <nav className="flex flex-wrap items-center gap-x-1 gap-y-1" aria-label="Relay Manager views">
        {mode !== "overview" && !hasOutcome ? (
          <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={goOverview}>
            Setup overview
          </Button>
        ) : null}
        {secondaryViews
          .filter(([key]) =>
            hasOutcome
              ? key === "history"
              : mode !== "review" || key !== "editor" || !currentEvents.length
          )
          .map(([key, label]) => (
            <Button
              key={key}
              variant="ghost"
              size="sm"
              aria-current={mode === key ? "page" : undefined}
              disabled={Boolean(busy)}
              onClick={() => {
                workflow.invalidate();
                navigate(key);
              }}
            >
              {label}
            </Button>
          ))}
      </nav>
      {mode !== "review" || owner ? (
        <Disclosure title={owner ? "Connected signer" : "Signer settings"}>
          {!connectedPubkey ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={signerBusy || Boolean(busy)}
              className="mb-2"
              onClick={connectSigner}
            >
              {signerBusy ? "Connecting…" : "Connect a signer"}
            </Button>
          ) : null}
          {signerControls}
        </Disclosure>
      ) : null}
      {accountControls}
    </div>
  );
}
