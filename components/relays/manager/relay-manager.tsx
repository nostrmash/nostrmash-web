"use client";

import { useSearchParams } from "next/navigation";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
      <div
        aria-hidden="true"
        className="bg-surface-raised h-3 w-2/3 rounded-md motion-safe:animate-pulse"
      />
      <div
        aria-hidden="true"
        className="bg-surface-raised h-3 w-1/2 rounded-md motion-safe:animate-pulse"
      />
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

  const selectedByUser = useRef(false);
  const cancelConnection = useCallback(() => {
    lookup.current?.controller.abort();
    lookup.current?.connection?.close();
    lookup.current = undefined;
    setSignerBusy(false);
    setAuthorizationUrl(undefined);
  }, []);

  useEffect(() => {
    const abort = () => {
      cancelConnection();
      workRef.current?.abort();
    };
    window.addEventListener("popstate", abort);
    return () => window.removeEventListener("popstate", abort);
  }, [cancelConnection]);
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
    if (authorizationUrl) authorizationLink.current?.focus({ preventScroll: true });
  }, [authorizationUrl]);

  useEffect(() => {
    if (!selectedByUser.current) return;
    selectedByUser.current = false;
    const heading = document.getElementById(pubkey ? "relay-account-heading" : "relay-welcome");
    if (!heading) return;
    heading.focus({ preventScroll: true });
    const bounds = heading.getBoundingClientRect();
    const headerHeight = document.getElementById("site-header")?.offsetHeight ?? 0;
    if (bounds.top < headerHeight || bounds.bottom > window.innerHeight) {
      window.scrollBy(0, bounds.top - headerHeight - 12);
    }
  }, [pubkey]);

  function select(key?: string) {
    if (key === pubkey && rawAccount === (key ?? null)) return;
    if (lookup.current?.connection?.close !== connected.current?.close || !connected.current) {
      cancelConnection();
    }
    workRef.current?.abort();
    selectedByUser.current = true;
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
        <section
          className="border-edge bg-surface rounded-2xl border px-5 py-7 sm:px-10 sm:py-12"
          aria-labelledby="relay-welcome"
        >
          <div className="max-w-2xl space-y-5">
            <div className="space-y-3">
              <h2
                id="relay-welcome"
                tabIndex={-1}
                className="text-ink text-3xl leading-tight font-semibold tracking-tight sm:text-4xl"
              >
                Make Nostr work better for you
              </h2>
              <p className="text-ink-soft max-w-xl text-base leading-relaxed">
                Choose relays to help people find your posts and send you messages. Start with a
                recommendation or choose your own.
              </p>
            </div>
            <Button
              size="lg"
              disabled={signerBusy}
              onClick={signer ? () => select(signer.pubkey) : connect}
            >
              {signer
                ? "Open my relay settings"
                : signerBusy
                  ? "Connecting…"
                  : "Connect my Nostr account"}
            </Button>
            <p className="text-ink-muted max-w-lg text-sm">
              Connecting lets us read your public settings. Your signer asks for approval before
              your changes are published.
            </p>
            {signerError || rawAccount ? (
              <p role="alert" className="text-ink-soft text-sm">
                {signerError || "The shared link does not contain a valid public account key."}
              </p>
            ) : null}
            <Disclosure title="Inspect a public account">
              <AccountLookup select={select} />
            </Disclosure>
            {remoteSigner}
            <Disclosure title="What are relays?">
              <p className="text-ink-muted text-sm leading-relaxed">
                Relays are servers that store and distribute posts, messages and account
                information. Different relays serve different purposes, and you can choose which
                ones your Nostr apps use.
              </p>
            </Disclosure>
          </div>
        </section>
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
        <Disclosure title="Explore relay rankings">
          {roles.loading ? (
            <ManagerSkeleton label="Loading relay roles…" />
          ) : (
            <RoleRankings roles={roles.data?.roles ?? []} relay={relay} />
          )}
        </Disclosure>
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
  const [stage, setStage] = useState<"editor">();
  const [authFor, setAuthFor] = useState<string>();
  const [consentFor, setConsentFor] = useState<number>();
  const workTitle = useRef<HTMLHeadingElement>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const workflowBar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const header = document.getElementById("site-header");
    const container = workspace.current;
    if (!header || !container) return;
    const update = () =>
      container.style.setProperty("--relay-header-height", `${header.offsetHeight}px`);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(header);
    return () => observer.disconnect();
  }, []);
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
  const selection = selected ?? ["public_inbox", "public_outbox"];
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

  function recommendationPreferences(): Drafts {
    if (!editorSeed || (!editorSeed.pinned.length && !editorSeed.excluded.length)) return drafts;
    const byRole = { ...drafts.byRole };
    for (const [role, urls] of Object.entries(editorSeed.draft)) {
      const pinned = editorSeed.pinned.filter((url) => urls.includes(url));
      if (!pinned.length && !editorSeed.excluded.length) continue;
      const scoped = byRole[role] ?? {};
      const inherited = endpoints(scoped.pinned?.trim() ? scoped.pinned : drafts.global.pinned);
      byRole[role] = {
        ...scoped,
        pinned: [...new Set([...inherited, ...pinned])].join("\n"),
        excluded: [...new Set([...endpoints(scoped.excluded), ...editorSeed.excluded])].join("\n"),
      };
    }
    return { ...drafts, byRole };
  }

  function optimize() {
    if (editingLocked) return;
    try {
      const request = optimizationRequest(
        pubkey,
        selection,
        preset,
        recommendationPreferences(),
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
        state?.scope === "recreation" || roles.some(canRestore)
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
  const applying = (
    [
      "checking",
      "timestamp",
      "signing",
      "signed",
      "publishing",
      "verifying",
      "retrying",
    ] as string[]
  ).includes(workflow.activity);
  const view = applying
    ? "apply"
    : workflow.publicationSettled
      ? "complete"
      : proposal
        ? "review"
        : "configure";
  const canCancel = ["recommending", "validating", "checking", "timestamp", "signing"].some(
    (activity) => activity === workflow.activity
  );
  const surface = workflow.publicationSettled
    ? "complete"
    : proposal
      ? "review"
      : (stage ?? "configure");
  const previousSurface = useRef(surface);
  useEffect(() => {
    if (surface === previousSurface.current) return;
    previousSurface.current = surface;
    workTitle.current?.focus({ preventScroll: true });
    const bounds = workTitle.current?.getBoundingClientRect();
    const barBottom = workflowBar.current?.getBoundingClientRect().bottom ?? 0;
    if (bounds && (bounds.top < barBottom || bounds.bottom > window.innerHeight)) {
      const offset = Math.min(barBottom, window.innerHeight / 2);
      window.scrollBy(0, bounds.top - offset - 12);
    }
  }, [surface]);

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
    if (
      workflow.published.every(({ receipts }) =>
        receipts.every(({ outcome }) => outcome === "accepted")
      )
    ) {
      setDrafts(recommendationPreferences());
      setEditorSeed(undefined);
    }
    setStage(undefined);
    setSampleRequested(true);
    setSampleRevision((value) => value + 1);
    workflow.closePublication();
  }

  function backToConfiguration() {
    workflow.invalidate();
    setStage(undefined);
  }

  function adjustProposal() {
    if (!proposal || !currentData) return;
    const base = currentDraft(currentData);
    setEditorSeed({
      draft: proposedDraft(proposal.plan, currentData),
      base,
      pinned: editorSeed?.pinned ?? [],
      excluded: editorSeed?.excluded ?? [],
    });
    setEditorRevision((value) => value + 1);
    workflow.invalidate();
    setStage("editor");
  }

  const draftPreview =
    editorSeed && currentData
      ? rebaseDraft(editorSeed.base, editorSeed.draft, currentDraft(currentData))
      : undefined;
  if (draftPreview && editorSeed) {
    for (const role of editorSeed.restoreRoles ?? []) draftPreview[role] = editorSeed.draft[role];
  }
  const draftChanged = Boolean(
    draftPreview && currentData && draftChanges(draftPreview, currentData).length
  );
  const canNarrow =
    eligibleGroups.length > 0 &&
    eligibleGroups.length < groups.length &&
    eligibleGroups.some(({ status }) => status !== "unchanged");
  const narrow = () =>
    workflow.narrow(eligibleGroups.flatMap(({ requested_roles }) => requested_roles));
  const renewal = workflow.review;
  const renewalHeading = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!renewal || !renewalHeading.current) return;
    const element = renewalHeading.current;
    element.focus({ preventScroll: true });
    const bounds = element.getBoundingClientRect();
    const barBottom = workflowBar.current?.getBoundingClientRect().bottom ?? 0;
    if (bounds.top < barBottom || bounds.top > window.innerHeight - 80) {
      const offset = Math.min(barBottom, window.innerHeight / 2);
      window.scrollBy(0, bounds.top - offset - 12);
    }
  }, [renewal]);
  const reviewDisabled =
    busy ||
    config.loading ||
    Boolean(config.error) ||
    Boolean(renewal && requiresConsent && !consent);
  const steps = [
    { id: "configure", label: "Configure" },
    { id: "review", label: "Review" },
    { id: "apply", label: "Apply & verify" },
  ] as const;
  const activeNumber =
    view === "complete" ? steps.length : steps.findIndex(({ id }) => id === view);
  const findings =
    diagnostics.data?.pubkey === pubkey
      ? (diagnostics.data.findings ?? []).filter(
          ({ code, role }) =>
            !(
              code === "missing_modern_config" && currentData?.account.modern_public !== "missing"
            ) &&
            !(
              fromSample &&
              code === "projection_missing" &&
              currentData?.account.roles.some(
                (entry) =>
                  entry.role === role &&
                  entry.event_id &&
                  !data?.account.roles.some(
                    (indexed) => indexed.role === role && indexed.event_id === entry.event_id
                  )
              )
            )
        )
      : undefined;
  const primaryAction =
    surface === "complete" ? (
      <Button disabled={busy} onClick={finishPublication}>
        {workflow.canRetry ? "Back to my relays" : "Review a fresh configuration"}
      </Button>
    ) : surface === "review" && owner && data && canCheck ? (
      <Button
        disabled={reviewDisabled}
        onClick={() => void workflow.apply(data, { consent, allowAuth: authConsent })}
      >
        {renewal && requiresConsent
          ? "Authorize and apply configuration"
          : renewal?.changes.length
            ? "Apply updated configuration"
            : "Apply configuration"}
      </Button>
    ) : surface === "review" && !owner && canCheck && !connectedPubkey ? (
      <Button disabled={signerBusy} onClick={connectSigner}>
        Connect this account’s signer
      </Button>
    ) : surface === "review" && canNarrow ? (
      <Button disabled={busy} onClick={narrow}>
        Review eligible lists only
      </Button>
    ) : surface === "editor" ? (
      <Button
        disabled={busy || !canValidate || !draftChanged}
        onClick={() => editorSeed && previewDraft(editorSeed)}
      >
        Validate draft
      </Button>
    ) : surface === "configure" && state && !config.error ? (
      <Button
        disabled={
          busy ||
          !selection.length ||
          config.loading ||
          (publicSample.loading && Boolean(indexedNeedsCheck))
        }
        onClick={optimize}
      >
        {owner ? state.action : "Preview recommendations"}
      </Button>
    ) : null;

  return (
    <div ref={workspace} className="mx-auto max-w-[72rem] space-y-4 sm:space-y-5">
      <header className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <ProfileAvatar
              profile={identity}
              size={44}
              alt=""
              className="border-edge shrink-0 rounded-full border"
            />
            <div className="min-w-0">
              <h2
                id="relay-account-heading"
                tabIndex={-1}
                className="text-ink text-lg leading-tight font-semibold break-words"
              >
                {owner && !profile.data ? "Your Nostr account" : displayName}
              </h2>
              <Link className="text-link font-mono text-xs" title={npub} href={`/profiles/${npub}`}>
                {truncateIdentifier(npub, "npub")}
              </Link>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {owner ? <Pill>Connected</Pill> : <Pill>Read-only</Pill>}
            {connectedPubkey ? (
              <Button variant="ghost" size="sm" onClick={disconnectSigner}>
                Disconnect signer
              </Button>
            ) : (
              <Button variant="secondary" size="sm" disabled={signerBusy} onClick={connectSigner}>
                {signerBusy ? "Connecting…" : "Connect my Nostr account"}
              </Button>
            )}
          </div>
        </div>
        {!owner ? (
          <p className="text-ink-muted text-sm">
            {connectedPubkey
              ? "Your signer controls a different account. You can inspect and preview changes here. Only this account’s signer can publish them."
              : "You can inspect this account and preview changes. Only its owner can apply them."}
            {connectedPubkey && inspectSigner ? (
              <Button variant="ghost" size="sm" onClick={inspectSigner}>
                Open my relay settings
              </Button>
            ) : null}
          </p>
        ) : null}
        {signerError ? (
          <p role="alert" className="text-ink-soft text-sm">
            {signerError}
          </p>
        ) : null}
        {remoteSigner}
      </header>

      {!data && config.loading ? <ManagerSkeleton /> : null}
      {data ? (
        <>
          <div
            ref={workflowBar}
            className="border-edge bg-surface sticky top-[calc(var(--relay-header-height,4rem)+0.375rem)] z-30 space-y-2 rounded-xl border p-2.5 shadow-sm sm:flex sm:items-center sm:justify-between sm:gap-4 sm:space-y-0 sm:px-4 [@media(max-height:480px)]:static"
          >
            <div className="min-w-0">
              <ol
                aria-label="Configuration progress"
                className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs sm:gap-x-3"
              >
                {steps.map(({ id, label }, index) => (
                  <li
                    key={id}
                    aria-current={
                      view === id || (view === "complete" && id === "apply") ? "step" : undefined
                    }
                    className={
                      index === activeNumber || (view === "complete" && id === "apply")
                        ? "text-ink font-semibold"
                        : "text-ink-muted"
                    }
                  >
                    {index > 0 ? (
                      <span className="text-ink-muted mr-1.5 sm:mr-3" aria-hidden="true">
                        ›
                      </span>
                    ) : null}
                    {index < activeNumber && (id !== "apply" || !hasOutcome) ? (
                      <span className="sr-only">Step reviewed. </span>
                    ) : null}
                    {view === "complete" && id === "apply" ? "Outcome" : label}
                  </li>
                ))}
              </ol>
              <p
                role="status"
                className={`text-ink-soft mt-1 text-xs leading-4 break-words ${view === "review" || view === "apply" ? "min-h-8 sm:min-h-4" : ""}`}
              >
                {workflow.busy ||
                  (!renewal && workflow.notice) ||
                  (renewal && surface === "review"
                    ? requiresConsent
                      ? "Review and authorize the list below."
                      : "Review what changed below."
                    : view === "review"
                      ? canCheck
                        ? "Nothing has been published. Review the lists below."
                        : "Review the details below for available next steps."
                      : view === "configure" && surface === "configure" && state
                        ? preset === "balanced"
                          ? "Balanced recommendations for everyday Nostr use."
                          : `${presets[preset].label} goal selected.`
                        : "")}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 [&>button]:transition-none! [&>button:first-child]:grow sm:[&>button:first-child]:grow-0">
              {primaryAction}
              {canCancel ? (
                <Button variant="ghost" onClick={workflow.cancel}>
                  Cancel
                </Button>
              ) : null}
              {surface === "configure" && state?.scope !== "recreation" && !busy ? (
                <Button
                  variant="secondary"
                  disabled={publicSample.loading && Boolean(indexedNeedsCheck)}
                  onClick={() => setStage("editor")}
                >
                  {editorSeed
                    ? "Resume relay draft"
                    : config.error
                      ? "Edit relay draft"
                      : "Edit manually"}
                </Button>
              ) : null}
            </div>
          </div>

          <section
            className={`${panel} space-y-4`}
            aria-labelledby="relay-workspace-title"
            aria-busy={busy || undefined}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2
                id="relay-workspace-title"
                tabIndex={-1}
                ref={workTitle}
                className={`${title} scroll-mt-44 focus:outline-none sm:scroll-mt-36`}
              >
                {surface === "complete"
                  ? "Publication outcome"
                  : surface === "review"
                    ? "Review changes"
                    : surface === "editor"
                      ? "Edit your relays"
                      : "Your relays"}
              </h2>
              {surface === "editor" || surface === "review" ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={editingLocked}
                  onClick={backToConfiguration}
                >
                  Back to my relays
                </Button>
              ) : null}
            </div>
            {config.error ? (
              <div className="border-edge space-y-2 border-y py-3">
                <p role="alert" className="text-ink-soft text-sm">
                  The relay index is unavailable. You can check signed public lists and edit a
                  draft. Validation and publication require a fresh connection to the service.
                </p>
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="secondary" onClick={reload} disabled={busy}>
                    Retry configuration
                  </Button>
                  {surface !== "configure" ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={busy || publicSample.loading}
                      onClick={checkSignedLists}
                    >
                      Check signed public lists
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
            {workflow.error ? (
              <div
                role="alert"
                className="border-edge bg-surface-raised rounded-xl border p-3 text-sm"
              >
                <p className="text-ink font-medium">{workflow.error}</p>
                <p className="text-ink-muted mt-1">
                  {surface === "complete"
                    ? "Check the receipts below to see whether anything was sent."
                    : "Nothing was published. Your draft or review is still here."}
                </p>
              </div>
            ) : null}
            {candidateNotice && surface === "configure" ? (
              <p role="status" className="text-ink-soft text-sm">
                {candidateNotice}
              </p>
            ) : null}

            {surface === "configure" ? (
              <>
                {state ? (
                  <div className="space-y-1 text-sm">
                    {state.status !== "Modern public list" ? (
                      <p className="text-ink font-semibold">{state.status}</p>
                    ) : null}
                    <p className="text-ink-muted">{state.description}</p>
                    {"historicalWarning" in state && state.historicalWarning ? (
                      <p className="text-ink-muted text-xs">{state.historicalWarning}</p>
                    ) : null}
                  </div>
                ) : null}
                <p className="text-ink-muted text-xs" role="status">
                  {publicSample.loading
                    ? "Checking signed public relay lists…"
                    : publicSample.error
                      ? "The relay check could not complete. Try checking signed lists again."
                      : fromSample
                        ? `Showing signed lists found directly on relays. The NostrMash index may still show an older copy.`
                        : config.data
                          ? `NostrMash index checked ${dateLabel(config.data.generated_at)}${needsRefresh ? " · some sources need a fresh check" : ""}`
                          : "Check signed public lists to look up this account."}
                </p>
                {currentData !== unavailableIndex ? (
                  <CurrentConfiguration config={currentData ?? data} />
                ) : null}

                <div className="border-edge space-y-3 border-t pt-4">
                  <div>
                    <h3 className="text-ink font-semibold">Recommended configuration</h3>
                    <p className="text-ink-muted mt-1 text-sm">
                      {presets[preset].label} suits{" "}
                      {preset === "balanced"
                        ? "everyday Nostr use. Start with the relays people use to find your posts and send you public events."
                        : "the relay goal you selected."}
                    </p>
                  </div>
                  <Disclosure title="Choose a goal or add optional roles">
                    <fieldset disabled={editingLocked} className="space-y-4">
                      <legend className="sr-only">Recommendation options</legend>
                      <label className="text-ink-soft block max-w-sm space-y-1 text-sm">
                        <span>Relay goal</span>
                        <select
                          value={preset}
                          className="border-edge bg-surface-sunken text-ink min-h-11 w-full rounded-lg border px-3 max-sm:text-base"
                          onChange={(event) => {
                            setPreset(event.target.value as RelayPreset);
                            workflow.invalidate();
                          }}
                        >
                          {Object.entries(presets).map(([key, value]) => (
                            <option key={key} value={key}>
                              {value.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <p className="text-ink-muted text-sm">{presets[preset].description}</p>
                      <fieldset className="space-y-1">
                        <legend className="text-ink text-sm font-medium">Lists to review</legend>
                        <p className="text-ink-muted text-sm">
                          Messaging and search are optional. Select them to include their changes in
                          the review.
                        </p>
                        {available.map((role) => (
                          <label
                            className="text-ink-soft flex min-h-10 items-center gap-2 text-sm"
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
                            />
                            {roleLabel(role.role)}
                            {canRestore(role.role) && !role.role.startsWith("public_") ? (
                              <span className="text-ink-muted text-xs">Deleted list</span>
                            ) : null}
                          </label>
                        ))}
                      </fieldset>
                      <ConstraintsForm
                        roles={available}
                        preset={preset}
                        drafts={drafts}
                        onChange={updateDrafts}
                      />
                    </fieldset>
                  </Disclosure>
                </div>
                <section
                  aria-label="Configuration diagnostics"
                  className="border-edge space-y-2 border-t pt-3"
                >
                  {findings?.length ? (
                    <>
                      <h3 className="text-ink font-semibold">What to check</h3>
                      <Findings findings={findings} />
                    </>
                  ) : findings ? (
                    <Findings findings={findings} />
                  ) : diagnostics.error ? (
                    <p className="text-ink-muted text-sm">
                      Configuration checks are unavailable. Refresh to try again.
                    </p>
                  ) : diagnostics.loading ? (
                    <p role="status" className="text-ink-muted text-sm">
                      Checking configuration…
                    </p>
                  ) : null}
                </section>
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || config.loading || publicSample.loading}
                    onClick={checkSignedLists}
                  >
                    Check signed public lists
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || config.loading}
                    onClick={reload}
                  >
                    Refresh configuration
                  </Button>
                </div>
                <Disclosure
                  title="Advanced lists and evidence"
                  description="Blocked relays, favorites, encrypted lists, media storage and protocol details"
                >
                  <Configuration
                    config={currentData ?? data}
                    roles={roles}
                    drafts={drafts}
                    includePrimary
                  />
                </Disclosure>
              </>
            ) : null}

            {surface === "editor" ? (
              <>
                {fromSample ? (
                  <p className="text-ink-muted text-xs">
                    Showing signed lists found directly on relays. The NostrMash index may still
                    show an older copy.
                  </p>
                ) : null}
                <RelayDraftEditor
                  key={editorRevision}
                  config={currentData ?? data}
                  seed={editorSeed}
                  busy={busy}
                  canValidate={canValidate}
                  onEdit={setEditorSeed}
                />
              </>
            ) : null}

            {surface === "review" && proposal ? (
              <>
                {renewal?.changes.length || (renewal && requiresConsent) ? (
                  <div
                    className="border-accent-soft/60 bg-surface-raised scroll-mt-44 space-y-3 rounded-xl border p-4 sm:scroll-mt-36"
                    aria-label="Updated review"
                    ref={renewalHeading}
                    tabIndex={-1}
                  >
                    {renewal.changes.length ? (
                      <div role="status">
                        <h3 className="text-ink font-semibold">
                          The relay check changed your review
                        </h3>
                        <ul className="text-ink-soft mt-1 list-disc space-y-1 pl-5 text-sm break-words">
                          {renewal.changes.map((change) => (
                            <li key={change}>{change}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {requiresConsent ? (
                      <div className="space-y-2">
                        <p className="text-ink-muted text-sm">
                          We checked signed sources and deletions on{" "}
                          {renewal.proposal.evidence?.completeHosts} relay hosts. Other relays may
                          have additional copies.
                        </p>
                        <label className="text-ink flex min-h-11 items-center gap-2 text-sm font-medium">
                          <input
                            type="checkbox"
                            className={checkbox}
                            disabled={busy}
                            checked={consent}
                            onChange={(event) =>
                              setConsentFor(event.target.checked ? renewal.expiresAt : undefined)
                            }
                          />
                          I authorize creating or restoring the relay lists shown here.
                        </label>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-ink-muted mr-auto text-sm">
                    {!owner
                      ? "Read-only preview"
                      : proposal.input.desired_relays
                        ? "Validated draft"
                        : `${presets[proposal.plan.preset].label} recommendation`}
                  </p>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={editingLocked}
                    onClick={adjustProposal}
                  >
                    Edit proposed relays
                  </Button>
                  {stage === "editor" ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={editingLocked}
                      onClick={workflow.invalidate}
                    >
                      Change draft
                    </Button>
                  ) : null}
                </div>
                <ProposalComparison
                  config={currentData ?? data}
                  plan={proposal.plan}
                  previous={renewal?.previous}
                  sources={proposal.evidence?.sources}
                  evidence={recommendationPlan}
                  addCandidate={addCandidate}
                />
                {!groups.length && proposal.plan.proposal.requires_review ? (
                  <div className="space-y-2 text-sm">
                    <p>
                      The relay service currently supports replacements only. Check signed public
                      lists for a list you can update.
                    </p>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={busy || publicSample.loading}
                      onClick={() => {
                        backToConfiguration();
                        checkSignedLists();
                      }}
                    >
                      Check signed sources for this proposal
                    </Button>
                  </div>
                ) : null}
                {canNarrow && canCheck && owner ? (
                  <Button variant="secondary" disabled={busy} onClick={narrow}>
                    Review eligible lists only
                  </Button>
                ) : null}
                {discussedTargets && canCheck ? (
                  <Disclosure title="Relays used to check and publish">
                    <div className="space-y-3 text-sm">
                      <div>
                        <p className="font-medium">Check current lists</p>
                        <ul className="space-y-1 break-all">
                          {discussedTargets.sources.map((url) => (
                            <li key={url}>{url}</li>
                          ))}
                        </ul>
                      </div>
                      {Object.entries(discussedTargets.byKind).map(([kind, urls]) => (
                        <div key={kind}>
                          <p className="font-medium">{configurationListLabel(Number(kind))}</p>
                          <ul className="space-y-1 break-all">
                            {urls.map((url) => (
                              <li key={url}>{url}</li>
                            ))}
                          </ul>
                        </div>
                      ))}
                      {owner ? (
                        <label className="text-ink-soft flex min-h-11 items-center gap-2">
                          <input
                            type="checkbox"
                            className={checkbox}
                            disabled={busy}
                            checked={authConsent}
                            onChange={(event) =>
                              setAuthFor(event.target.checked ? authFingerprint : undefined)
                            }
                          />
                          Allow my signer to authenticate if a listed relay requires it. This shares
                          my public key with that relay.
                        </label>
                      ) : null}
                    </div>
                  </Disclosure>
                ) : null}
              </>
            ) : null}

            {surface === "complete" ? (
              <>
                <PublicationResults
                  entries={workflow.published}
                  config={data}
                  canRetry={workflow.canRetry}
                  additional={workflow.additionalDestinations(data)}
                  busy={busy}
                  retry={() => void workflow.retryPublication()}
                  addDestination={(id, url) => void workflow.retryPublication({ id, url })}
                  verify={workflow.reverify}
                />
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy || config.loading}
                  onClick={reload}
                >
                  Refresh configuration
                </Button>
              </>
            ) : null}
          </section>
        </>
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
    </div>
  );
}
