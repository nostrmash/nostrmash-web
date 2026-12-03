"use client";

import { useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type RefObject,
} from "react";

import Link from "@/components/app-link";
import { ProfileAvatar } from "@/components/explorer/profile-avatar";
import { profileLabel, truncateIdentifier } from "@/components/explorer/utils";
import { Button } from "@/components/ui/button";
import { Disclosure } from "@/components/ui/disclosure";
import { Input } from "@/components/ui/input";
import { Pill } from "@/components/ui/pill";
import { SectionCard } from "@/components/ui/section-card";
import { getRelayManagerProfile, relayManagerApi } from "@/lib/api/endpoints/relay-manager";
import {
  optimizeRequestSchema,
  type RelayConfig,
  type RelayPreset,
  type RelayRole,
} from "@/lib/api/schemas/relay-manager";
import { browserSignerConnection, type SignerConnection } from "@/lib/nostr/browser-signer";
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
import {
  currentDraft,
  draftChanges,
  proposedDraft,
  rebaseDraft,
  type DraftRole,
} from "@/lib/relays/manager/draft";
import { endpoints, optimizationRequest, type Drafts } from "@/lib/relays/manager/constraints";
import {
  accountKey,
  normalizeRelayEndpoint,
  relayManagerHref,
} from "@/lib/relays/manager/identity";
import {
  configurationListLabel,
  dateLabel,
  presets,
  roleLabel,
} from "@/lib/relays/manager/presentation";
import type { HistoryEntry } from "@/lib/relays/manager/history";

import { ConstraintsForm } from "./constraints-form";
import { Recommendations, RoleRankings, type CandidateAction } from "./relay-candidates";
import { Configuration, CurrentConfiguration, Findings } from "./relay-configuration";
import { RelayDraftEditor, type Editor } from "./relay-draft-editor";
import { ProposalComparison } from "./relay-proposal";
import { PublicationHistory, PublicationResults } from "./relay-publication";
import { useRelayData } from "./use-relay-data";
import { useRelayWorkflow, type ConnectedSigner } from "./use-relay-workflow";

const panel = "min-w-0 rounded-2xl border border-edge bg-surface/55 p-4 sm:p-6";
const title = "nm-title text-ink";
const checkbox =
  "accent-accent focus-visible:ring-accent-soft size-4 shrink-0 focus-visible:ring-2";
type SignerAttempt = { controller: AbortController; connection?: SignerConnection };

export function ManagerSkeleton({ label = "Loading relay configuration…" }: { label?: string }) {
  return (
    <div role="status" className="border-edge space-y-3 rounded-2xl border p-5">
      <p className="text-ink-muted text-sm">{label}</p>
      <div aria-hidden="true" className="bg-surface-raised h-3 w-2/3 animate-pulse rounded-md" />
      <div aria-hidden="true" className="bg-surface-raised h-3 w-1/2 animate-pulse rounded-md" />
    </div>
  );
}

function AccountLookup({ pubkey, select }: { pubkey?: string; select: (pubkey?: string) => void }) {
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const key = accountKey(input);
    if (!key) {
      setError("Enter a valid npub, nprofile or 64-character public key.");
      return;
    }
    setError("");
    setInput("");
    select(key);
  }
  return (
    <form className="min-w-0 space-y-2" onSubmit={submit}>
      <label className="text-ink-soft block text-sm font-medium" htmlFor="relay-account">
        {pubkey ? "Inspect another account" : "Inspect an account"}
      </label>
      <div className="flex flex-wrap items-stretch gap-2 sm:flex-nowrap">
        <Input
          id="relay-account"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          maxLength={2048}
          placeholder="npub, nprofile or public key"
          spellCheck={false}
          autoCapitalize="none"
          autoComplete="off"
          aria-invalid={Boolean(error)}
          aria-describedby={error ? "relay-account-error" : undefined}
        />
        <Button type="submit">Inspect account</Button>
      </div>
      {error ? (
        <p id="relay-account-error" role="alert" className="text-ink-soft text-sm">
          {error}
        </p>
      ) : null}
    </form>
  );
}

function RemoteSigner({
  connect,
  cancel,
  busy,
}: {
  connect: (address: string) => void;
  cancel: () => void;
  busy: boolean;
}) {
  return (
    <Disclosure title="Use a mobile or remote signer">
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const address = new FormData(form).get("address");
          form.reset();
          if (typeof address === "string") connect(address);
        }}
      >
        <p className="text-ink-muted text-sm">
          Get a connection link from your signer app and paste it here.
        </p>
        <label className="block space-y-1 text-sm">
          <span>Remote signer link</span>
          <Input
            name="address"
            type="password"
            className="max-sm:text-base"
            enterKeyHint="go"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="bunker://…"
            maxLength={8192}
            required
            disabled={busy}
          />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" className="scroll-mt-24" disabled={busy}>
            Connect remote signer
          </Button>
          {busy ? (
            <Button type="button" size="sm" variant="secondary" onClick={cancel}>
              Cancel connection
            </Button>
          ) : null}
        </div>
      </form>
    </Disclosure>
  );
}

export function RelayManager() {
  const query = useSearchParams();
  const rawAccount = query.get("viewer");
  const pubkey = rawAccount ? accountKey(rawAccount) : undefined;
  const rawRelay = query.get("relay");
  const relay = rawRelay ? normalizeRelayEndpoint(rawRelay) : undefined;
  const [signer, setSigner] = useState<ConnectedSigner>();
  const [signerBusy, setSignerBusy] = useState(false);
  const [signerError, setSignerError] = useState("");
  const [authorizationUrl, setAuthorizationUrl] = useState<string>();
  const [roleRevision, setRoleRevision] = useState(0);
  const roles = useRelayData(relayManagerApi.roles, roleRevision);
  const workRef = useRef<AbortController>(undefined);
  const authorizationLink = useRef<HTMLAnchorElement>(null);
  const lookup = useRef<SignerAttempt>(undefined);
  const connected = useRef<ConnectedSigner>(undefined);

  useEffect(() => {
    const abort = () => workRef.current?.abort();
    window.addEventListener("popstate", abort);
    return () => window.removeEventListener("popstate", abort);
  }, []);
  useEffect(
    () => () => {
      const pending = lookup.current;
      const active = connected.current;
      lookup.current = undefined;
      connected.current = undefined;
      pending?.controller.abort();
      pending?.connection?.close();
      active?.close();
    },
    []
  );
  useEffect(() => {
    if (authorizationUrl) authorizationLink.current?.focus();
  }, [authorizationUrl]);

  function select(key?: string) {
    if (key === pubkey && rawAccount === (key ?? null)) return;
    workRef.current?.abort();
    window.history.pushState(null, "", relayManagerHref(key, relay));
  }

  async function openSigner(address?: string) {
    if (lookup.current) return;
    setSignerError("");
    setAuthorizationUrl(undefined);
    const attempt: SignerAttempt = { controller: new AbortController() };
    lookup.current = attempt;
    setSignerBusy(true);
    try {
      if (address) {
        const { connectRemoteSigner, remoteSignerAddress } =
          await import("@/lib/nostr/relay-manager-remote-signer");
        if (!remoteSignerAddress(address)) {
          setSignerError("Paste a valid bunker:// link from your signer app.");
          return;
        }
        attempt.connection = await connectRemoteSigner(
          address,
          attempt.controller.signal,
          (url) => {
            if (
              lookup.current === attempt ||
              (attempt.connection && connected.current?.close === attempt.connection.close)
            )
              setAuthorizationUrl(url);
          }
        );
      } else {
        attempt.connection = browserSignerConnection();
        if (!attempt.connection) {
          setSignerError(
            "No browser signer was found. Use a mobile or remote signer, or inspect a public account."
          );
          return;
        }
      }
      const key = await attempt.connection.signer.getPublicKey();
      if (lookup.current !== attempt) return;
      if (!attempt.connection.isConnected() || !/^[0-9a-f]{64}$/i.test(key)) {
        throw new Error("Invalid public key");
      }
      workRef.current?.abort();
      const current = key.toLowerCase();
      connected.current?.close();
      connected.current = { ...attempt.connection, pubkey: current };
      setSigner(connected.current);
      if (!new URL(window.location.href).searchParams.get("viewer")) select(current);
    } catch {
      if (lookup.current === attempt)
        setSignerError(
          "The signer did not return a public key. Check your signer app and try again."
        );
    } finally {
      if (connected.current?.close !== attempt.connection?.close) attempt.connection?.close();
      if (lookup.current === attempt) {
        lookup.current = undefined;
        setSignerBusy(false);
        setAuthorizationUrl(undefined);
      }
    }
  }

  const connect = () => void openSigner();

  function cancelConnection() {
    lookup.current?.controller.abort();
    lookup.current?.connection?.close();
    lookup.current = undefined;
    setSignerBusy(false);
    setAuthorizationUrl(undefined);
  }

  function disconnect() {
    cancelConnection();
    workRef.current?.abort();
    connected.current?.close();
    connected.current = undefined;
    setSignerError("");
    setSigner(undefined);
  }

  function signerLost() {
    workRef.current?.abort();
    connected.current?.close();
    connected.current = undefined;
    setAuthorizationUrl(undefined);
    setSigner(undefined);
    setSignerError(
      "The signer disconnected or switched accounts. Connect it again to manage this configuration."
    );
  }

  const owner = pubkey && signer?.pubkey === pubkey ? signer : undefined;
  const remoteSigner = (
    <>
      {!signer ? (
        <RemoteSigner
          connect={(address) => void openSigner(address)}
          cancel={cancelConnection}
          busy={signerBusy}
        />
      ) : null}
      {authorizationUrl ? (
        <p role="status" className="text-ink-soft text-sm">
          Your signer requested confirmation.{" "}
          <a
            className="text-link underline"
            ref={authorizationLink}
            href={authorizationUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => setAuthorizationUrl(undefined)}
          >
            Open {new URL(authorizationUrl).host}
          </a>
        </p>
      ) : null}
    </>
  );
  return (
    <>
      {!pubkey ? (
        <div className={`${panel} space-y-5`}>
          <div className="max-w-2xl space-y-2">
            <h2 className={title}>Manage your account’s relays</h2>
            <p className="text-ink-muted text-sm leading-relaxed">
              Connect your signer to manage your own configuration, or inspect any public account.
            </p>
          </div>
          {remoteSigner}
          <div className="grid items-end gap-3 lg:grid-cols-[minmax(0,1fr)_auto]">
            <AccountLookup pubkey={pubkey} select={select} />
            <Button
              variant="secondary"
              disabled={signerBusy}
              onClick={signer ? () => select(signer.pubkey) : connect}
            >
              {signer ? "Inspect signer account" : signerBusy ? "Connecting…" : "Connect a signer"}
            </Button>
          </div>
          {signerError || rawAccount ? (
            <p role="alert" className="text-ink-muted text-sm">
              {signerError || "The shared link does not contain a valid public account key."}
            </p>
          ) : null}
        </div>
      ) : null}
      {roles.error ? (
        <p className="text-ink-muted text-sm">
          {roles.error}{" "}
          <Button variant="secondary" size="sm" onClick={() => setRoleRevision(roleRevision + 1)}>
            Retry role catalog
          </Button>
        </p>
      ) : null}
      {pubkey ? (
        <>
          <AccountWorkspace
            key={pubkey}
            pubkey={pubkey}
            owner={owner}
            roles={roles.data?.roles ?? []}
            workRef={workRef}
            onSignerLost={signerLost}
            connectSigner={connect}
            remoteSigner={remoteSigner}
            signerBusy={signerBusy}
            connectedPubkey={signer?.pubkey}
            disconnectSigner={disconnect}
            signerError={signerError}
            inspectSigner={signer ? () => select(signer.pubkey) : undefined}
            relay={relay}
          />
          <Disclosure title="Switch account">
            <AccountLookup key={pubkey} pubkey={pubkey} select={select} />
            <Button variant="ghost" size="sm" onClick={() => select()}>
              Clear account
            </Button>
          </Disclosure>
        </>
      ) : (
        <SectionCard
          title="Explore role rankings"
          description="Compare public adoption and observed capability across Nostr relay roles."
          id="rankings"
        >
          {roles.loading ? (
            <ManagerSkeleton label="Loading relay roles…" />
          ) : (
            <RoleRankings roles={roles.data?.roles ?? []} relay={relay} />
          )}
        </SectionCard>
      )}
    </>
  );
}

function AccountWorkspace({
  pubkey,
  owner,
  roles,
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
}: {
  pubkey: string;
  owner?: ConnectedSigner;
  roles: RelayRole[];
  workRef: RefObject<AbortController | undefined>;
  onSignerLost: () => void;
  relay?: string;
  connectSigner: () => void;
  remoteSigner: React.ReactNode;
  signerBusy: boolean;
  connectedPubkey?: string;
  disconnectSigner: () => void;
  signerError: string;
  inspectSigner?: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const [recommendationRevision, setRecommendationRevision] = useState(0);
  const [preset, setPreset] = useState<RelayPreset>("balanced");
  const [selected, setSelected] = useState<string[]>();
  const [drafts, setDrafts] = useState<Drafts>({ global: {}, byRole: {} });
  const [stage, setStage] = useState<"strategy" | "editor">();
  const [authFor, setAuthFor] = useState<string>();
  const [consentFor, setConsentFor] = useState<number>();
  const workTitle = useRef<HTMLHeadingElement>(null);
  const [editorSeed, setEditorSeed] = useState<Editor>();
  const [editorRevision, setEditorRevision] = useState(0);
  const [loadEvidence, setLoadEvidence] = useState(false);
  const [candidateNotice, setCandidateNotice] = useState("");
  const loadConfig = useCallback(
    (signal: AbortSignal) => relayManagerApi.config(pubkey, signal),
    [pubkey]
  );
  const loadProfile = useCallback(
    (signal: AbortSignal) => getRelayManagerProfile(pubkey, signal),
    [pubkey]
  );
  const loadDiagnostics = useCallback(
    (signal: AbortSignal) => relayManagerApi.diagnostics(pubkey, signal),
    [pubkey]
  );
  const loadRecommendations = useCallback(
    (signal: AbortSignal) => relayManagerApi.recommendations(pubkey, preset, signal),
    [pubkey, preset]
  );
  const config = useRelayData(loadConfig, revision);
  const unavailableIndex = useMemo(() => unavailableRelayIndex(pubkey), [pubkey]);
  const data = config.data ?? (config.error || stage === "editor" ? unavailableIndex : undefined);
  const canValidate = Boolean(
    config.data?.public_configuration && !config.error && !config.loading
  );
  const reload = () => {
    setRevision((value) => value + 1);
    setRecommendationRevision((value) => value + 1);
  };
  const workflow = useRelayWorkflow({ pubkey, owner, workRef, reload, onSignerLost });
  const [sampleRequested, setSampleRequested] = useState(false);
  const [sampleRevision, setSampleRevision] = useState(0);
  const loadPublicSample = useCallback(
    async (signal: AbortSignal) => {
      if (!data) return;
      const evidence = await refreshSourceEvidence(data, { pubkey }, signal, {
        inspectPublic: true,
      });
      return { evidence, checkedAt: Date.now() };
    },
    [data, pubkey]
  );
  const indexedNeedsCheck =
    config.data?.account.modern_public === "missing" ||
    config.data?.public_configuration?.next_operation === "refresh" ||
    config.data?.sources.some(({ kind, requires_refresh }) => kind === 10002 && requires_refresh);
  const autoCheck = Boolean(owner && indexedNeedsCheck) || Boolean(workflow.published.length);
  const publicSample = useRelayData(
    data && (sampleRequested || autoCheck) ? loadPublicSample : undefined,
    sampleRevision
  );
  const profile = useRelayData(loadProfile);
  const diagnostics = useRelayData(
    config.data && !config.error ? loadDiagnostics : undefined,
    revision
  );
  const recommendations = useRelayData(
    loadEvidence ? loadRecommendations : undefined,
    recommendationRevision
  );
  const available = roles.filter((role) => roleCanOptimize(role.role));
  const selection =
    selected ??
    available
      .filter((role) => role.role === "public_inbox" || role.role === "public_outbox")
      .map((role) => role.role);
  const busy = Boolean(workflow.busy);
  const editingLocked = busy || Boolean(workflow.published.length);
  const identity = profile.data ?? { pubkey };
  const npub = hexToNpub(pubkey) ?? pubkey;
  const displayName = profile.data ? profileLabel(identity) : "Public account";

  function updateDrafts(next: Drafts) {
    workflow.invalidate();
    setCandidateNotice("");
    setDrafts(next);
  }

  const addCandidate: CandidateAction = (role, raw, field) => {
    if (editingLocked || !available.some((item) => item.role === role)) return;
    const url = normalizeRelayEndpoint(raw);
    if (!url)
      return workflow.reportError("This endpoint cannot be used as a Nostr relay candidate.");
    const scoped = drafts.byRole[role] ?? {};
    const inherit =
      field === "pinned" && !scoped.pinned?.trim() ? endpoints(drafts.global.pinned) : [];
    const next = [...new Set([...inherit, ...endpoints(scoped[field]), url])].join("\n");
    updateDrafts({ ...drafts, byRole: { ...drafts.byRole, [role]: { ...scoped, [field]: next } } });
    setSelected([...new Set([...selection, role])]);
    setCandidateNotice(
      `${field === "pinned" ? "Pinned" : "Excluded"} ${url} for ${roleLabel(role)} on your next optimization.`
    );
  };

  function optimize(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editingLocked) return;
    try {
      const request = optimizationRequest(
        pubkey,
        selection,
        preset,
        drafts,
        state?.scope === "creation" ||
          Boolean(
            data?.public_configuration &&
            selection.some(
              (role) =>
                !role.startsWith("public_") &&
                currentData?.account.roles.find((entry) => entry.role === role)?.availability ===
                  "missing"
            )
          ),
        state?.scope === "recreation" || selection.some(canRestore)
      );
      setCandidateNotice("");
      void workflow.optimize(withObservedSources(request));
    } catch (error) {
      workflow.reportError(
        error instanceof Error ? error.message : "Review the optimization constraints."
      );
    }
  }

  function withObservedSources(request: ReturnType<typeof optimizationRequest>) {
    if (!observed || currentData === data) return request;
    const { evidence } = observed;
    return {
      ...request,
      source_events: data?.blocklist
        ? (evidence.candidates ?? evidence.sources)
        : data?.public_configuration
          ? evidence.sources
          : evidence.sources.filter(({ kind }) => kind !== 3),
      ...(data?.public_configuration && evidence.deletions.length
        ? { deletion_events: evidence.deletions }
        : {}),
    };
  }

  function previewDraft(editor: Editor) {
    if (!canValidate || !currentData) return;
    try {
      const baseDraft = currentDraft(currentData);
      const draft = rebaseDraft(editor.base, editor.draft, baseDraft);
      for (const role of editor.restoreRoles ?? []) draft[role] = editor.draft[role];
      const roles = draftChanges(draft, currentData);
      const request = optimizationRequest(
        pubkey,
        roles,
        preset,
        drafts,
        state?.scope === "creation" ||
          roles.some(
            (role) =>
              !role.startsWith("public_") &&
              currentData.account.roles.find((entry) => entry.role === role)?.availability ===
                "missing"
          ),
        state?.scope === "recreation"
      );
      const desired_relays = Object.fromEntries(roles.map((role) => [role, draft[role]]));
      const base = optimizeRequestSchema.parse(request);
      const by_role = { ...base.constraints?.by_role };
      for (const role of roles) {
        by_role[role] = {
          ...(editor.restoreRoles?.includes(role)
            ? { min: 0, max: Math.max(1, draft[role].length) }
            : {}),
          ...by_role[role],
          ...(editor.pinned.length
            ? {
                pinned: [
                  ...new Set([
                    ...(by_role[role]?.pinned ?? base.constraints?.global?.pinned ?? []),
                    ...editor.pinned.filter((url) => draft[role].includes(url)),
                  ]),
                ],
              }
            : {}),
          ...(editor.excluded.length
            ? {
                excluded: [...new Set([...(by_role[role]?.excluded ?? []), ...editor.excluded])],
              }
            : {}),
        };
      }
      setEditorSeed({ ...editor, draft, base: baseDraft });
      void workflow.optimize(
        withObservedSources(
          optimizeRequestSchema.parse({
            ...base,
            constraints: { ...base.constraints, by_role },
            desired_relays,
          })
        )
      );
    } catch (error) {
      workflow.reportError(
        error instanceof Error ? error.message : "The draft could not be validated."
      );
    }
  }

  function canRestore(role: string) {
    return Boolean(
      currentData?.public_configuration &&
      currentData.sources.some(
        ({ kind, status }) =>
          status === "deleted" &&
          available.some((item) => item.role === role && item.kinds.includes(kind))
      )
    );
  }

  const observed =
    (publicSample.data?.checkedAt ?? 0) >= (workflow.observed?.checkedAt ?? 0)
      ? publicSample.data
      : workflow.observed;
  const previous = observed === publicSample.data ? workflow.observed : publicSample.data;
  const currentData = [previous, observed].reduce<RelayConfig | undefined>(
    (current, sample) =>
      current && sample ? projectPublicSample(current, sample.evidence) : current,
    data
  );
  const fromSample = currentData !== data;
  const state =
    currentData && (currentData !== unavailableIndex || !config.error)
      ? accountConfigurationState(currentData)
      : undefined;
  const needsSetup = Boolean(state && state.scope !== "replacement");
  const needsRefresh =
    data?.sources.some((source) => source.requires_refresh) ||
    data?.account.roles.some((role) => role.truncated);
  const proposal = workflow.proposal;
  const groups = proposal?.plan.proposal.event_groups ?? [];
  const requiresConsent = groups.some(
    (group) => group.operation === "creation" || group.operation === "recreation"
  );
  const eligibleGroups = groups.filter(
    (group) =>
      (group.status === "unchanged" && group.operation === "unchanged") ||
      (group.structurally_valid &&
        group.constraints_satisfied &&
        !group.blocking_reasons?.length &&
        ["ready_for_source_check", "owner_review_required"].includes(group.status))
  );
  const canCheck = Boolean(
    proposal &&
    (groups.length
      ? proposal.plan.constraints_satisfied &&
        (eligibleGroups.length === groups.length ||
          groups.some((group) => group.status === "source_refresh_required")) &&
        groups.some((group) => group.operation !== "unchanged")
      : !proposal.plan.proposal.requires_review &&
        proposal.plan.constraints_satisfied &&
        (proposalEvents(proposal.plan).length > 0 || proposal.plan.proposal.requires_refresh))
  );
  const discussedTargets =
    proposal && data ? (workflow.review?.targets ?? relayTargets(data, proposal.plan)) : undefined;
  const authFingerprint = discussedTargets ? JSON.stringify(discussedTargets) : undefined;
  const authConsent = authFor !== undefined && authFor === authFingerprint;
  const consent = consentFor !== undefined && consentFor === workflow.review?.expiresAt;

  const hasOutcome = workflow.published.length > 0;
  useEffect(() => {
    if (proposal || stage || hasOutcome) workTitle.current?.focus();
  }, [proposal, stage, hasOutcome, editorRevision]);

  const recommendationPlan =
    recommendations.data?.pubkey === pubkey ? recommendations.data : undefined;

  function restorePrevious(entry: HistoryEntry) {
    if (!entry.previous || !currentData || busy || hasOutcome) return;
    const base = currentDraft(currentData);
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
    setStage("editor");
  }

  function checkSignedLists() {
    if (busy) return;
    if (!hasOutcome) workflow.invalidate();
    setSampleRequested(true);
    setSampleRevision((value) => value + 1);
  }

  function finishPublication() {
    setStage(undefined);
    setSampleRequested(true);
    setSampleRevision((value) => value + 1);
    workflow.closePublication();
  }

  return (
    <>
      <header className={`${panel} space-y-4`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <ProfileAvatar
              profile={identity}
              size={56}
              alt=""
              className="border-edge shrink-0 rounded-full border"
            />
            <div className="min-w-0">
              <h2 className={title}>{displayName}</h2>
              <Link className="text-link font-mono text-sm" title={npub} href={`/profiles/${npub}`}>
                {truncateIdentifier(npub, "npub")}
              </Link>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || config.loading}
              onClick={() => {
                if (!workflow.published.length) workflow.invalidate();
                reload();
              }}
            >
              Refresh configuration
            </Button>
            {connectedPubkey ? (
              <Button variant="ghost" size="sm" onClick={disconnectSigner}>
                Disconnect signer
              </Button>
            ) : (
              <Button variant="secondary" size="sm" disabled={signerBusy} onClick={connectSigner}>
                {signerBusy ? "Connecting…" : "Connect a signer"}
              </Button>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2" aria-live="polite">
          {config.data ? (
            <Pill tone="freshness">
              {config.loading
                ? "Refreshing · previous indexed snapshot"
                : `${config.error ? "Last indexed snapshot" : "Index checked"} ${dateLabel(config.data.generated_at)}`}
            </Pill>
          ) : null}
          {!profile.loading && !profile.data ? <Pill>Profile metadata unavailable</Pill> : null}
          {needsRefresh ? <Pill>Stale or incomplete sources</Pill> : null}
          {fromSample ? <Pill tone="freshness">Signed relay evidence · index pending</Pill> : null}
          {owner ? <Pill tone="entity">Signer owns this account</Pill> : <Pill>Read-only</Pill>}
        </div>
        {signerError ? (
          <p role="alert" className="text-ink-muted text-sm">
            {signerError}
          </p>
        ) : null}
        {remoteSigner}
        {config.error ? (
          <div className="space-y-2">
            <p role="alert" className="text-ink-muted text-sm">
              The relay index is unavailable. You can check signed public lists and edit a draft.
              Validation and publication require a fresh connection to the service.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={reload} disabled={busy}>
                Retry configuration
              </Button>
              {!stage && !hasOutcome ? (
                <Button size="sm" variant="secondary" onClick={() => setStage("editor")}>
                  {editorSeed ? "Resume relay draft" : "Edit relay draft"}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
        {!data && config.loading ? <ManagerSkeleton /> : null}
        {state ? (
          <div className="border-edge space-y-3 border-t pt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1">
                <p className="text-ink font-semibold">{state.status}</p>
                <p className="text-ink-muted text-sm">{state.description}</p>
                {"historicalWarning" in state && state.historicalWarning ? (
                  <p className="text-ink-muted text-xs">{state.historicalWarning}</p>
                ) : null}
              </div>
              {!stage && !hasOutcome && !config.error ? (
                <div className="flex flex-wrap gap-2">
                  <Button
                    disabled={publicSample.loading && Boolean(indexedNeedsCheck)}
                    onClick={() => setStage("strategy")}
                  >
                    {state.action}
                  </Button>
                  {state.scope !== "recreation" ? (
                    <Button
                      variant="secondary"
                      disabled={publicSample.loading && Boolean(indexedNeedsCheck)}
                      onClick={() => setStage("editor")}
                    >
                      {editorSeed
                        ? "Resume relay draft"
                        : state.status === "Legacy public configuration"
                          ? "Keep or edit legacy relays"
                          : needsSetup
                            ? "Set up manually"
                            : "Edit configuration"}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
            {connectedPubkey && !owner ? (
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-ink-muted text-xs">
                  Connected to another account ·{" "}
                  {truncateIdentifier(hexToNpub(connectedPubkey) ?? connectedPubkey, "npub")}
                </p>
                {inspectSigner ? (
                  <Button variant="ghost" size="sm" onClick={inspectSigner}>
                    Inspect signer account
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </header>

      {data ? (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
          <section className={`${panel} space-y-4`} aria-labelledby="current-title">
            <h2 className={title} id="current-title">
              Current configuration
            </h2>
            {publicSample.loading || observed || publicSample.error ? (
              <p className="text-ink-muted text-xs" role="status">
                {publicSample.loading
                  ? "Checking signed public relay lists…"
                  : publicSample.error
                    ? publicSample.error
                    : fromSample
                      ? `Signed public evidence · ${observed?.evidence.completeHosts ?? 0} relay hosts completed the sample.`
                      : (observed?.evidence.completeHosts ?? 0) >= 2
                        ? "The sampled relays returned no additional signed public configuration."
                        : "The relay sample could not complete. Try again to check the published lists."}
              </p>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              disabled={busy || config.loading || publicSample.loading}
              onClick={checkSignedLists}
            >
              Check signed public lists
            </Button>
            {currentData === unavailableIndex ? (
              <p className="text-ink-muted text-sm">
                Check signed public lists to look up this account.
              </p>
            ) : (
              <CurrentConfiguration config={currentData ?? data} />
            )}
            <Disclosure
              title="Other lists and relay evidence"
              description="Favorites, blocked relays, custom sets, Blossom and source details"
            >
              <Configuration config={currentData ?? data} roles={roles} drafts={drafts} />
            </Disclosure>
          </section>

          {stage || workflow.published.length ? (
            <section className={`${panel} scroll-mt-24 space-y-4`} aria-labelledby="optimize-title">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id="optimize-title" tabIndex={-1} ref={workTitle} className={title}>
                  {workflow.published.length
                    ? "Publication outcome"
                    : proposal
                      ? "Review changes"
                      : stage === "editor"
                        ? "Edit relay draft"
                        : "Choose a strategy"}
                </h2>
                {!workflow.published.length ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => {
                      workflow.invalidate();
                      setStage(undefined);
                    }}
                  >
                    Back to configuration
                  </Button>
                ) : null}
              </div>
              {stage === "strategy" && !proposal && !workflow.published.length ? (
                <form onSubmit={optimize} noValidate>
                  <fieldset disabled={editingLocked} className="space-y-4 disabled:opacity-65">
                    <legend className="sr-only">Optimization strategy</legend>
                    <p className="text-ink-muted text-sm">
                      Preview what will change before connecting a signer. The default strategy
                      balances relay coverage and reliability.
                    </p>
                    <Button
                      className="w-full sm:w-auto"
                      type="submit"
                      disabled={!selection.length || config.loading || Boolean(config.error)}
                    >
                      {needsSetup ? "Preview relay configuration" : "Get recommendations"}
                    </Button>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {Object.entries(presets).map(([key, value]) => (
                        <label
                          key={key}
                          className="border-edge has-checked:border-accent-soft has-checked:bg-surface-raised flex cursor-pointer gap-2 rounded-xl border p-3"
                        >
                          <input
                            type="radio"
                            name="relay-strategy"
                            className="accent-accent mt-1 size-4 shrink-0"
                            checked={preset === key}
                            onChange={() => setPreset(key as RelayPreset)}
                          />
                          <span className="space-y-1">
                            <span className="text-ink block text-sm font-medium">
                              {value.label}
                            </span>
                            <span className="text-ink-muted block text-xs">
                              {value.description}
                            </span>
                          </span>
                        </label>
                      ))}
                    </div>
                    <Disclosure
                      title="Roles to optimize"
                      description={
                        selection.map(roleLabel).join(", ") || "Choose role lists to include."
                      }
                    >
                      <div className="grid gap-2 sm:grid-cols-2">
                        {available.map((role) => (
                          <label
                            className="text-ink-soft flex items-center gap-2 py-1.5 text-sm"
                            key={role.role}
                          >
                            <input
                              type="checkbox"
                              className={checkbox}
                              checked={selection.includes(role.role)}
                              onChange={(event) => {
                                setSelected(
                                  event.target.checked
                                    ? [...selection, role.role]
                                    : selection.filter((item) => item !== role.role)
                                );
                                workflow.invalidate();
                              }}
                            />{" "}
                            {roleLabel(role.role)}
                            {canRestore(role.role) && !role.role.startsWith("public_") ? (
                              <span className="text-ink-muted text-xs">
                                (deleted · restoration)
                              </span>
                            ) : data.account.roles.find((entry) => entry.role === role.role)
                                ?.availability === "missing" && !role.role.startsWith("public_") ? (
                              <span className="text-ink-muted text-xs">(optional · no list)</span>
                            ) : null}
                          </label>
                        ))}
                      </div>
                      <p className="text-ink-muted mt-2 text-xs">
                        Inbox and outbox share one published list. Marmot can also use its outbox.
                      </p>
                    </Disclosure>
                    <ConstraintsForm
                      roles={available}
                      preset={preset}
                      drafts={drafts}
                      onChange={updateDrafts}
                    />
                  </fieldset>
                </form>
              ) : null}
              {stage === "editor" && !proposal && !workflow.published.length ? (
                <RelayDraftEditor
                  key={editorRevision}
                  config={currentData ?? data}
                  seed={editorSeed}
                  busy={busy}
                  canValidate={canValidate}
                  onEdit={setEditorSeed}
                  onPreview={previewDraft}
                />
              ) : null}
              {workflow.busy || workflow.notice || candidateNotice ? (
                <p role="status" className="text-ink-soft text-sm">
                  {workflow.busy || workflow.notice || candidateNotice}
                </p>
              ) : null}
              {workflow.error ? (
                <p role="alert" className="text-ink-soft border-edge rounded-xl border p-3 text-sm">
                  {workflow.error}
                </p>
              ) : null}

              {workflow.published.length ? (
                <div className="border-edge space-y-3 border-t pt-4">
                  <PublicationResults
                    entries={workflow.published}
                    config={data}
                    canRetry={workflow.canRetry}
                    additional={workflow.additionalDestinations(data)}
                    retryBlocked={!workflow.canRetry}
                    busy={busy}
                    retry={() => void workflow.retryPublication()}
                    addDestination={(id, url) => void workflow.retryPublication({ id, url })}
                    verify={workflow.reverify}
                    close={finishPublication}
                  />
                </div>
              ) : null}

              {proposal && !workflow.published.length ? (
                <section
                  className="border-edge space-y-4 border-t pt-5"
                  aria-labelledby="proposal-title"
                >
                  <h3 id="proposal-title" className={title}>
                    Proposed configuration
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        setEditorSeed({
                          draft: proposedDraft(proposal.plan, currentData ?? data),
                          base: currentDraft(currentData ?? data),
                          pinned: [],
                          excluded: [],
                        });
                        workflow.invalidate();
                        setStage("editor");
                      }}
                    >
                      Edit proposed relays
                    </Button>
                    <Button variant="ghost" size="sm" disabled={busy} onClick={workflow.invalidate}>
                      Change {stage === "editor" ? "draft" : "strategy"}
                    </Button>
                  </div>
                  {canCheck && owner ? (
                    <a
                      className="text-link inline-flex min-h-11 items-center text-sm underline sm:hidden"
                      href="#relay-apply"
                    >
                      Go to application review
                    </a>
                  ) : null}
                  <ProposalComparison
                    config={currentData ?? data}
                    plan={proposal.plan}
                    sources={proposal.evidence?.sources}
                    evidence={recommendationPlan}
                    addCandidate={addCandidate}
                  />
                  {!groups.length && proposal.plan.proposal.requires_review ? (
                    <div className="border-edge space-y-2 rounded-xl border p-3 text-sm">
                      <p>
                        The relay service currently supports replacements only. Check signed public
                        lists to see whether this account already has a list you can update.
                      </p>
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy || publicSample.loading}
                        onClick={checkSignedLists}
                      >
                        Check signed sources for this proposal
                      </Button>
                    </div>
                  ) : null}
                  {eligibleGroups.length > 0 &&
                  eligibleGroups.length < groups.length &&
                  eligibleGroups.some((group) => group.status !== "unchanged") ? (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        workflow.narrow(eligibleGroups.flatMap((group) => group.requested_roles))
                      }
                    >
                      Review eligible lists only
                    </Button>
                  ) : null}
                  {discussedTargets && canCheck ? (
                    <Disclosure
                      title="Relays used to check and publish"
                      description="Review the destinations before choosing whether to authenticate"
                    >
                      <div className="space-y-3 text-sm">
                        <p className="font-medium">Check current sources</p>
                        <p className="text-ink-muted text-xs">
                          The source sample uses known discovery relays and eligible account relays.
                          Publication prioritizes public outbox members and discovery relays.
                        </p>
                        <ul className="space-y-1 break-all">
                          {discussedTargets.sources.map((url) => (
                            <li key={url}>{url}</li>
                          ))}
                        </ul>
                        {Object.entries(discussedTargets.byKind).map(([kind, urls]) => (
                          <div key={kind}>
                            <p className="font-medium">
                              Publish {configurationListLabel(Number(kind)).toLowerCase()}
                            </p>
                            <ul className="space-y-1 break-all">
                              {urls.map((url) => (
                                <li key={url}>{url}</li>
                              ))}
                            </ul>
                          </div>
                        ))}
                        {owner ? (
                          <label className="text-ink-soft flex items-start gap-2">
                            <input
                              type="checkbox"
                              className={checkbox}
                              disabled={busy}
                              checked={authConsent}
                              onChange={(event) =>
                                setAuthFor(event.target.checked ? authFingerprint : undefined)
                              }
                            />
                            Allow my signer to authenticate if a listed relay requires it. This
                            shares my public key with that relay.
                          </label>
                        ) : null}
                      </div>
                    </Disclosure>
                  ) : null}
                  <div id="relay-apply" className="scroll-mt-24" />
                  {workflow.review && requiresConsent ? (
                    <div className="border-edge space-y-3 rounded-xl border p-3">
                      <p className="text-ink-muted text-sm">
                        Discovery checked {workflow.review.proposal.evidence?.completeHosts} relay
                        hosts. Other relays may have additional copies.
                      </p>
                      <ul className="space-y-1 text-sm">
                        {groups
                          .filter(
                            (group) =>
                              group.operation === "creation" || group.operation === "recreation"
                          )
                          .map((group) => (
                            <li key={group.coordinate.kind}>
                              {group.operation === "recreation" ? "Restore" : "Create"}{" "}
                              {configurationListLabel(group.coordinate.kind).toLowerCase()}
                              {group.operation === "recreation"
                                ? ` · ${group.coordinate.kind}:${truncateIdentifier(group.coordinate.pubkey, "pubkey")}:`
                                : ""}
                            </li>
                          ))}
                      </ul>
                      <label className="text-ink-soft flex items-start gap-2 text-sm">
                        <input
                          type="checkbox"
                          className={checkbox}
                          disabled={busy}
                          checked={consent}
                          onChange={(event) =>
                            setConsentFor(
                              event.target.checked ? workflow.review?.expiresAt : undefined
                            )
                          }
                        />
                        I authorize the listed changes after this bounded relay check.
                      </label>
                    </div>
                  ) : null}
                  {owner && canCheck ? (
                    <div className="bg-surface/95 border-edge sticky bottom-2 z-10 rounded-xl border p-2 sm:static sm:border-none sm:bg-transparent sm:p-0">
                      <Button
                        className="w-full sm:w-auto"
                        disabled={
                          busy ||
                          config.loading ||
                          Boolean(config.error) ||
                          Boolean(workflow.review && requiresConsent && !consent)
                        }
                        onClick={() => workflow.apply(data, { consent, allowAuth: authConsent })}
                      >
                        {workflow.review && requiresConsent
                          ? "Authorize and apply configuration"
                          : "Apply configuration"}
                      </Button>
                    </div>
                  ) : !owner && canCheck ? (
                    <div className="space-y-2">
                      <p className="text-ink-muted text-sm">
                        Applying changes requires the signer that controls this account.
                      </p>
                      <Button disabled={signerBusy} onClick={connectSigner}>
                        Connect this account’s signer
                      </Button>
                    </div>
                  ) : null}
                </section>
              ) : null}
            </section>
          ) : (
            <section className={`${panel} space-y-3`} aria-label="Configuration diagnostics">
              <h2 className={title}>Configuration checks</h2>
              {workflow.busy || workflow.notice ? (
                <p role="status" className="text-ink-soft text-sm">
                  {workflow.busy || workflow.notice}
                </p>
              ) : null}
              {workflow.error ? (
                <p role="alert" className="text-ink-soft text-sm">
                  {workflow.error}
                </p>
              ) : null}
              {diagnostics.loading && !diagnostics.data ? (
                <p role="status" className="text-ink-muted text-sm">
                  Checking configuration…
                </p>
              ) : null}
              {diagnostics.error ? (
                <p className="text-ink-muted text-sm">{diagnostics.error}</p>
              ) : null}
              {diagnostics.data?.pubkey === pubkey ? (
                <Findings
                  findings={(diagnostics.data.findings ?? []).filter(
                    ({ code, role }) =>
                      !(
                        code === "missing_modern_config" &&
                        currentData?.account.modern_public !== "missing"
                      ) &&
                      !(
                        fromSample &&
                        code === "projection_missing" &&
                        currentData?.account.roles.some(
                          (entry) =>
                            entry.role === role &&
                            entry.event_id &&
                            !data.account.roles.some(
                              (indexed) =>
                                indexed.role === role && indexed.event_id === entry.event_id
                            )
                        )
                      )
                  )}
                />
              ) : null}
            </section>
          )}
        </div>
      ) : null}

      <PublicationHistory
        pubkey={pubkey}
        busy={busy}
        recheck={workflow.recheckHistory}
        restore={state && !hasOutcome ? restorePrevious : undefined}
      />

      <Disclosure
        title="Explore recommendations and rankings"
        description="Compare public adoption, relay capability and account-specific evidence"
      >
        {!loadEvidence ? (
          <Button size="sm" variant="secondary" onClick={() => setLoadEvidence(true)}>
            Load relay evidence
          </Button>
        ) : (
          <div className="space-y-4">
            {recommendations.loading ? (
              <p role="status" className="text-ink-muted text-sm">
                Loading recommendations…
              </p>
            ) : null}
            {recommendations.error ? (
              <p className="text-ink-muted text-sm">
                {recommendations.error}{" "}
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setRecommendationRevision(recommendationRevision + 1)}
                >
                  Retry recommendations
                </Button>
              </p>
            ) : null}
            {recommendationPlan ? (
              <Recommendations plan={recommendationPlan} addCandidate={addCandidate} />
            ) : null}
            <RoleRankings roles={roles} relay={relay} addCandidate={addCandidate} />
          </div>
        )}
      </Disclosure>
    </>
  );
}
