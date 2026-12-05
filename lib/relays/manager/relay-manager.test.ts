import { afterEach, describe, expect, it, vi } from "vitest";

import {
  currentRelay,
  fixtureAccounts,
  fixtureLegacy,
  fixtureDeletion,
  managerFixture,
  matchesFixtureFilter,
  managerPubkey,
  nextRelay,
  readOnlyPubkey,
  signFixture,
  sourceEvent,
} from "../../../e2e/relay-manager-fixture.mjs";
import type { ApiError } from "@/lib/api/errors";
import { relayManagerApi } from "@/lib/api/endpoints/relay-manager";
import {
  capabilitiesSchema,
  configurationSchema,
  optimizationSchema,
  verificationSchema,
  type OptimizeRequest,
  type RelayConfig,
  type RelayPlan,
  type SignedEvent,
} from "@/lib/api/schemas/relay-manager";
import { encodeNprofile, hexToNpub } from "@/lib/nostr/nip19";
import { accountConfigurationState, projectPublicSample } from "./account-state";
import {
  assertPublishableEndpoints,
  groupSigningTemplates,
  hasUnreviewedDeletion,
  refreshSourceEvidence,
  signedBlocklist,
  proposalFingerprint,
  refreshSources,
  relayTargets,
  signingTemplates,
  signTemplates,
  type SourceEvidence,
} from "./apply";
import { exactExclusionReview, optimizationRequest } from "./constraints";
import { accountKey, normalizeRelayEndpoint, relayManagerHref, secureSocketUrl } from "./identity";
import { compareEvents, publishToRelay, readRelayDeletions, validateSignedEvent } from "./protocol";
import { suggestionReason } from "./setup";

const request = {
  pubkey: managerPubkey,
  roles: ["public_inbox"],
  preset: "balanced",
} satisfies OptimizeRequest;
const signal = () => new AbortController().signal;
const url = (path: string) => new URL(path, "https://api.example");
const fixture = (path: string, body?: unknown) => managerFixture(url(path), async () => body);
const optimize = (body: unknown) => fixture("/api/v1/relays/optimize", body);
const now = Math.floor(Date.now() / 1000);

async function ready(): Promise<RelayPlan> {
  return optimizationSchema.parse(await optimize(request));
}

async function configuration(): Promise<RelayConfig> {
  const parsed = configurationSchema.parse(
    await fixture(`/api/v1/profiles/${managerPubkey}/relay-config`)
  );
  return { ...parsed, sources: parsed.sources ?? [] };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("guided recommendation evidence", () => {
  it("puts unverified Search evidence ahead of increased declaration overlap", async () => {
    const plan = await ready();
    const template = plan.roles[0]!;
    plan.roles = [
      {
        ...template,
        role: "search",
        selection: { ...template.selection, current_coverage: 0, proposed_coverage: 0.63 },
        recommendations: [
          {
            action: "add",
            role: "search",
            suggested: nextRelay,
            reason_codes: ["search_advertised"],
            text: "Selected under the minimum size.",
            confidence: 0.62,
            confidence_label: "medium",
            attention_required: false,
          },
        ],
      },
    ];
    expect(suggestionReason(plan, 10007)).toContain("lacks a verified Search result");
    plan.roles[0]!.recommendations![0]!.reason_codes = ["search_verified"];
    expect(suggestionReason(plan, 10007)).toContain("overlap with more");
    plan.roles[0]!.recommendations![0]!.reason_codes = null;
    expect(suggestionReason(plan, 10007)).toContain("lacks a verified Search result");
  });
});

describe("public relay identity and constraints", () => {
  it("revalidates an honored exclusion as an exact draft without masking other failures", async () => {
    const plan = await ready();
    plan.proposal.application_contract = "relay-config-v1";
    plan.constraints_satisfied = false;
    const excluded = { code: "excluded", text: "A current relay was excluded." };
    plan.unsatisfied_constraints = [excluded];
    const role = plan.roles.find(({ role }) => role === "public_inbox")!;
    role.selection.constraints_satisfied = false;
    role.selection.unsatisfied_constraints = [excluded];
    const input = {
      ...request,
      constraints: { global: { excluded: [currentRelay] } },
    };

    expect(exactExclusionReview(input, plan)).toEqual({ public_inbox: [nextRelay] });
    expect(
      exactExclusionReview({ ...input, constraints: { excluded: [nextRelay] } }, plan)
    ).toBeUndefined();
    plan.unsatisfied_constraints.push({
      code: "insufficient_redundancy",
      text: "More relays required.",
    });
    expect(exactExclusionReview(input, plan)).toBeUndefined();
  });

  it("rejects a role pin that conflicts with a normalized global exclusion", () => {
    expect(() =>
      optimizationRequest(
        managerPubkey,
        ["public_inbox"],
        "balanced",
        {
          global: { excluded: `${currentRelay}/` },
          byRole: { public_inbox: { pinned: currentRelay } },
        },
        false,
        false
      )
    ).toThrow(`Public inbox pins and excludes ${currentRelay}`);
  });
  it("normalizes supported public representations and keeps relay hints out of account links", () => {
    expect(accountKey(managerPubkey.toUpperCase())).toBe(managerPubkey);
    expect(accountKey(`nostr:${hexToNpub(managerPubkey)}`)).toBe(managerPubkey);
    const pointer = encodeNprofile({ pubkey: managerPubkey, relays: [currentRelay] })!;
    expect(accountKey(pointer)).toBe(managerPubkey);
    expect(relayManagerHref(accountKey(pointer))).toBe(`/relays/manager?viewer=${managerPubkey}`);
    expect(accountKey("nsec1thisisnotpublic")).toBeUndefined();
  });

  it("preserves endpoint paths and rejects malformed, private and insecure socket destinations", () => {
    expect(normalizeRelayEndpoint(" WSS://EXAMPLE.COM/path/ ")).toBe("wss://example.com/path/");
    expect(normalizeRelayEndpoint("wss://relay.example/")).toBe("wss://relay.example");
    expect(normalizeRelayEndpoint("wss://user@relay.example")).toBeUndefined();
    expect(normalizeRelayEndpoint("https://relay.example")).toBeUndefined();
    expect(normalizeRelayEndpoint("wss://relay.example?redirect=elsewhere")).toBeUndefined();
    expect(secureSocketUrl("wss://127.1")).toBeUndefined();
    expect(secureSocketUrl("wss://foo.local")).toBeUndefined();
    expect(secureSocketUrl("ws://relay.example")).toBeUndefined();
  });

  it("validates counts, pins and excluded endpoints while preserving the chosen preset", () => {
    const drafts = {
      global: { excluded: currentRelay, retain_existing: "no" },
      byRole: { public_inbox: { pinned: nextRelay, min: "1", max: "2" } },
    };
    expect(
      optimizationRequest(managerPubkey, request.roles, "privacy", drafts, false, false)
    ).toMatchObject({
      preset: "privacy",
      constraints: {
        global: { excluded: [currentRelay], retain_existing: false },
        by_role: { public_inbox: { pinned: [nextRelay], min: 1, max: 2 } },
      },
    });
    expect(() =>
      optimizationRequest(
        managerPubkey,
        request.roles,
        "balanced",
        {
          global: {},
          byRole: { public_inbox: { min: "4", max: "1" } },
        },
        false,
        false
      )
    ).toThrow("minimum cannot exceed");
    expect(() =>
      optimizationRequest(
        managerPubkey,
        request.roles,
        "balanced",
        {
          global: { excluded: "ftp://invalid" },
          byRole: {},
        },
        false,
        false
      )
    ).toThrow("valid ws:// or wss://");
  });
});

describe("Relay Intelligence contract", () => {
  it("keeps missing and explicitly empty lists, source freshness and Marmot sharing distinct", async () => {
    const config = await configuration();
    expect(config.account.roles.find(({ role }) => role === "dm_inbox")?.availability).toBe(
      "missing"
    );
    const modified = structuredClone(config);
    modified.account.roles[0]!.availability = "empty";
    modified.account.roles[0]!.relays = [];
    modified.sources[0]!.status = "stale";
    modified.sources[0]!.requires_refresh = true;
    const parsed = configurationSchema.parse(modified);
    expect(parsed.account.roles[0]?.availability).toBe("empty");
    expect(parsed.sources?.[0]?.requires_refresh).toBe(true);
    expect(config.account.keypackage_discovery).toBe("nip65_outbox");
  });

  it("keeps privacy nulls and future evidence statuses separate from verified evidence", async () => {
    const data = await fixture(`/api/v1/relays/capabilities?relay_url=${nextRelay}`);
    const parsed = capabilitiesSchema.parse(data);
    const evidence = capabilitiesSchema.parse({
      ...parsed,
      capabilities: {
        ...parsed.capabilities,
        future_transport: { status: "temporarily_unavailable", source: "probe", confidence: 0.1 },
      },
    });
    expect(evidence.capabilities.future_transport?.status).toBe("temporarily_unavailable");
    expect(evidence.privacy.gift_wrap_accepted).toBe(true);
    expect(evidence.privacy.authenticated_observer_exposure).toBeNull();
    expect(evidence.privacy.comprehensive).toBe(false);
  });

  it("allows unsafe and partially safe previews without granting signing authority", async () => {
    const unreadable = optimizationSchema.parse(
      await optimize({ ...request, pubkey: readOnlyPubkey })
    );
    expect(unreadable.proposal.source_complete).toBe(false);
    expect(unreadable.proposal.requires_refresh).toBe(true);
    const plan = await ready();
    plan.proposal.requires_refresh = true;
    expect(plan.proposal.public_relays?.proposal_safe).toBe(true);
    expect(() => signingTemplates(plan, request, [sourceEvent], now)).toThrow("not marked");
  });

  it("distinguishes optimizer overload and client rate limiting", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: "overloaded" } },
          { status: 503, headers: { "Retry-After": "0" } }
        )
      )
      .mockResolvedValueOnce(Response.json(await ready()))
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: "rate_limited" } },
          { status: 429, headers: { "Retry-After": "8" } }
        )
      );
    vi.stubGlobal("fetch", fetcher);
    await expect(relayManagerApi.optimize(request, signal())).resolves.toMatchObject({
      pubkey: managerPubkey,
    });
    await expect(relayManagerApi.optimize(request, signal())).rejects.toMatchObject({
      status: 429,
      code: "rate_limited",
      retryAfter: "8",
    } satisfies Partial<ApiError>);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("retains the difference between exact retrieval and latest-version agreement", () => {
    const data = verificationSchema.parse({
      signature_valid: true,
      event_id: sourceEvent.id,
      retrieved_count: 1,
      exact_retrieved_count: 1,
      latest_agreement_count: 0,
      latest_agreement: false,
      partial: true,
      sample_verified: false,
      sample_agreement: false,
      reason: "conflict",
      note: "One relay returned a newer version.",
      relays: [
        {
          relay_url: currentRelay,
          outcome: "conflict",
          retrieved: true,
          latest_verified: true,
          latest_agrees: false,
          latest_id: "a".repeat(64),
        },
      ],
    });
    expect(data.relays?.[0]).toMatchObject({
      retrieved: true,
      latest_agrees: false,
      outcome: "conflict",
    });
  });
});

describe("signing safety", () => {
  it("preserves the complete approved backend patch and validates the result", async () => {
    const templates = signingTemplates(await ready(), request, [sourceEvent], now);
    const signer = { getPublicKey: async () => managerPubkey, signEvent: vi.fn(signFixture) };
    const [signed] = await signTemplates(signer, templates, signal());
    expect(await validateSignedEvent(signed)).toEqual(signed);
    expect(signed?.content).toBe("preserved content");
    expect(signed?.tags).toContainEqual(["custom", "keep"]);
    expect(signed?.tags).toContainEqual(["r", nextRelay, "read"]);
    expect(signer.signEvent).toHaveBeenCalledTimes(1);
  });

  it("keeps the approved patch stable through advisory score and ordering changes", async () => {
    const plan = await ready();
    const refreshed = structuredClone(plan);
    refreshed.generated_at = "2026-07-30T10:20:00.000Z";
    refreshed.proposal.warnings = [{ code: "health_age", text: "Updated probe age." }];
    refreshed.roles.reverse();
    for (const role of refreshed.roles) {
      role.selection.selected?.reverse();
      for (const recommendation of role.recommendations ?? []) {
        recommendation.attention_required = true;
        recommendation.confidence = 0.1;
      }
    }
    expect(proposalFingerprint(refreshed)).toBe(proposalFingerprint(plan));
    refreshed.proposal.public_relays!.tags!.reverse();
    expect(proposalFingerprint(refreshed)).not.toBe(proposalFingerprint(plan));
  });

  it("requires another review for a new deletion and accepts proof of the already reviewed deletion", async () => {
    const plan = await ready();
    const proof = signFixture({
      pubkey: managerPubkey,
      kind: 5,
      created_at: now,
      content: "",
      tags: [["a", `10006:${managerPubkey}:`]],
    });
    const evidence = {
      sources: [sourceEvent],
      deletions: [proof],
      deletedKinds: new Map([[10006, [proof]]]),
      completeHosts: 2,
    };
    expect(hasUnreviewedDeletion(plan, evidence, undefined)).toBe(true);
    expect(hasUnreviewedDeletion(plan, evidence, [proof])).toBe(false);
    plan.blocklist = {
      state: "deleted",
      deletion: { coordinate_deleted_at: proof.created_at },
      requires_refresh: false,
    };
    expect(hasUnreviewedDeletion(plan, evidence, undefined)).toBe(false);
    plan.blocklist.deletion = { coordinate_deleted_at: proof.created_at - 1 };
    expect(hasUnreviewedDeletion(plan, evidence, undefined)).toBe(true);
  });

  it("invalidates approval when the patch source changes and rejects a recently replaced timestamp", async () => {
    const plan = await ready();
    const newer = signFixture({ ...sourceEvent, created_at: now });
    const refreshed = optimizationSchema.parse(
      await optimize({ ...request, source_events: [newer] })
    );
    expect(proposalFingerprint(refreshed)).not.toBe(proposalFingerprint(plan));
    expect(() => signingTemplates(plan, request, [newer], now)).toThrow("independently refreshed");
    expect(() => signingTemplates(refreshed, request, [newer], now)).toThrow("too recent");
  });

  it.each(["creation", "recreation"] as const)(
    "honors the backend review hold for %s even with preview consent",
    async (change) => {
      const plan = await ready();
      plan.proposal.public_relays!.change = change;
      plan.proposal.requires_review = true;
      expect(() =>
        signingTemplates(
          plan,
          { ...request, allow_create: true, allow_recreate: true },
          [sourceEvent],
          now
        )
      ).toThrow("not marked");
    }
  );

  it("rejects an unsatisfied mandatory constraint and a duplicate shared event", async () => {
    const plan = await ready();
    plan.constraints_satisfied = false;
    expect(() => signingTemplates(plan, request, [sourceEvent], now)).toThrow("not marked");
    plan.constraints_satisfied = true;
    plan.proposal.lists = [plan.proposal.public_relays!];
    expect(() => signingTemplates(plan, request, [sourceEvent], now)).toThrow(
      "single shared replacement"
    );
  });

  it("honors signer rejection, account mismatch and an account switch during signing", async () => {
    const templates = signingTemplates(await ready(), request, [sourceEvent], now);
    const noSignature = vi.fn(async () => {
      throw new Error("rejected");
    });
    await expect(
      signTemplates(
        { getPublicKey: async () => managerPubkey, signEvent: noSignature },
        templates,
        signal()
      )
    ).rejects.toThrow("declined");
    noSignature.mockClear();
    await expect(
      signTemplates(
        { getPublicKey: async () => readOnlyPubkey, signEvent: noSignature },
        templates,
        signal()
      )
    ).rejects.toThrow("no longer controls");
    expect(noSignature).not.toHaveBeenCalled();
    const controller = new AbortController();
    await expect(
      signTemplates(
        {
          getPublicKey: async () => managerPubkey,
          signEvent: async (event) => {
            controller.abort(new Error("account changed"));
            return signFixture(event);
          },
        },
        templates,
        controller.signal
      )
    ).rejects.toThrow("account changed");
  });

  it("rejects signatures with modified content, modified tags, or invalid signature bytes", async () => {
    const templates = signingTemplates(await ready(), request, [sourceEvent], now);
    for (const signEvent of [
      async (event: SignedEvent) => signFixture({ ...event, content: "changed" }),
      async (event: SignedEvent) => signFixture({ ...event, tags: [] }),
      async (event: SignedEvent) => ({ ...signFixture(event), sig: "f".repeat(128) }),
    ]) {
      await expect(
        signTemplates(
          {
            getPublicKey: async () => managerPubkey,
            signEvent: (event) => signEvent(event as SignedEvent),
          },
          templates,
          signal()
        )
      ).rejects.toThrow("invalid, expired, or");
    }
  });
});

class ControlledSocket {
  static handler: (socket: ControlledSocket, frame: unknown[]) => void;
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    queueMicrotask(() => this.onopen?.());
  }
  send(frame: string) {
    ControlledSocket.handler(this, JSON.parse(frame));
  }
  receive(frame: unknown[]) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  close() {}
}

function relayFixtures(
  events: SignedEvent[] | ((socket: ControlledSocket) => SignedEvent[]),
  mode?: (
    socket: ControlledSocket,
    targeted: boolean
  ) => "end" | "timeout" | "ignore" | "closed" | undefined
) {
  vi.stubGlobal("WebSocket", ControlledSocket);
  ControlledSocket.handler = (socket, [, subscription, ...filters]) => {
    const behavior = mode?.(
      socket,
      filters.some((filter) => Boolean((filter as Record<string, unknown>)["#a"]))
    );
    for (const event of typeof events === "function" ? events(socket) : events)
      if (
        filters.some((filter) => matchesFixtureFilter(event, filter)) ||
        (behavior === "ignore" && event.kind === 5)
      )
        socket.receive(["EVENT", subscription, event]);
    if (behavior === "closed")
      socket.receive(["CLOSED", subscription, "error: sample interrupted"]);
    else if (behavior !== "timeout") socket.receive(["EOSE", subscription]);
  };
}

function signedVariant(
  kind: number,
  tags: string[][],
  time = sourceEvent.created_at,
  content = ""
): SignedEvent {
  return signFixture({ pubkey: managerPubkey, kind, created_at: time, content, tags });
}

describe("source precedence and targeted deletions", () => {
  async function sample(events: SignedEvent[]) {
    relayFixtures(events);
    return refreshSourceEvidence(await configuration(), request, signal());
  }

  it("uses the older signed survivor when only the indexed winner is individually deleted", async () => {
    const older = signedVariant(10002, [["r", currentRelay]], sourceEvent.created_at - 1);
    const remove = signedVariant(5, [["e", sourceEvent.id]], sourceEvent.created_at + 1);
    const evidence = await sample([older, sourceEvent, remove]);
    expect(evidence.sources.map(({ id }) => id)).toEqual([older.id]);
    expect(evidence.candidates?.map(({ id }) => id)).toEqual([sourceEvent.id, older.id]);
    expect(evidence.deletedKinds.has(10002)).toBe(false);
    expect(evidence.deletions.map(({ id }) => id)).toEqual([remove.id]);
  });

  it("uses the lower ID for signed events with the same timestamp", async () => {
    const other = signedVariant(10002, [["r", nextRelay]]);
    const evidence = await sample([sourceEvent, other]);
    expect(evidence.sources[0]?.id).toBe([sourceEvent.id, other.id].sort()[0]);
  });

  it("suppresses all covered versions and retains a publication after the coordinate cutoff", async () => {
    const older = signedVariant(10002, [["r", currentRelay]], sourceEvent.created_at - 1);
    const remove = signedVariant(5, [["a", `10002:${managerPubkey}:`]]);
    const later = signedVariant(10002, [["r", nextRelay]], sourceEvent.created_at + 1);
    expect((await sample([older, sourceEvent, remove])).deletedKinds.get(10002)).toEqual([remove]);
    const evidence = await sample([later, older, sourceEvent, remove]);
    expect(evidence.sources).toEqual([later]);
    expect(evidence.deletedKinds.has(10002)).toBe(false);
  });

  it("finds an applicable deletion past 80 irrelevant historical deletions", async () => {
    const history = Array.from({ length: 95 }, (_, index) =>
      signedVariant(
        5,
        [["e", index.toString(16).padStart(64, "0")]],
        sourceEvent.created_at + index
      )
    );
    const removal = signedVariant(5, [["e", sourceEvent.id]]);
    const evidence = await sample([...history, sourceEvent, removal]);
    expect(evidence.deletedKinds.get(10002)).toEqual([removal]);
    expect(evidence.deletions).toEqual([removal]);
  });

  it("retains a signed deletion that arrived before timeout and excludes a relay that ignored filters", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const removal = signedVariant(5, [["e", sourceEvent.id]]);
    const unrelated = signedVariant(5, [["e", "b".repeat(64)]]);
    relayFixtures([removal, unrelated], (_socket, targeted) => (targeted ? "timeout" : undefined));
    const pending = readRelayDeletions(
      "wss://nos.lol",
      managerPubkey,
      [`10002:${managerPubkey}:`],
      [sourceEvent.id],
      signal()
    );
    await vi.advanceTimersByTimeAsync(5001);
    await expect(pending).resolves.toEqual({ complete: false, events: [removal] });
    relayFixtures([removal, unrelated], (_socket, targeted) => (targeted ? "ignore" : undefined));
    await expect(
      readRelayDeletions(
        "wss://nos.lol",
        managerPubkey,
        [`10002:${managerPubkey}:`],
        [sourceEvent.id],
        signal()
      )
    ).resolves.toEqual({ complete: false, events: [removal] });
    const cfg = await configuration();
    relayFixtures([sourceEvent, unrelated], (_socket, targeted) =>
      targeted ? "ignore" : undefined
    );
    await expect(refreshSourceEvidence(cfg, request, signal())).rejects.toThrow(
      "Fewer than two relay hosts"
    );
  });

  it("uses positive evidence from an incomplete responder and rejects an unseen newer indexed version", async () => {
    const newer = signedVariant(10002, [["r", nextRelay]], sourceEvent.created_at + 10);
    const cfg = await configuration();
    relayFixtures(
      (socket) => (socket.url.includes("purplepag.es") ? [sourceEvent, newer] : [sourceEvent]),
      (socket, targeted) =>
        !targeted && socket.url.includes("purplepag.es") ? "closed" : undefined
    );
    const partial = await refreshSourceEvidence(cfg, request, signal());
    expect(partial.completeHosts).toBe(2);
    expect(partial.sources[0]?.id).toBe(newer.id);
    cfg.sources[0]!.canonical_event_id = newer.id;
    relayFixtures([sourceEvent]);
    await expect(refreshSourceEvidence(cfg, request, signal())).rejects.toThrow(
      "could not establish"
    );
  });

  it("refuses a relevant proof set that exceeds the backend budget", async () => {
    const kinds = [10002, 10006, 3, 10050, 10007, 10051, 10012, 10102];
    const other = signedVariant(10002, [["r", currentRelay]], sourceEvent.created_at + 2);
    const deletions = kinds.map((kind) => signedVariant(5, [["a", `${kind}:${managerPubkey}:`]]));
    const cfg = await configuration();
    cfg.account.modern_public = "missing";
    relayFixtures([sourceEvent, other, ...deletions, signedVariant(5, [["e", other.id]])]);
    await expect(
      refreshSourceEvidence(
        cfg,
        {
          ...request,
          roles: ["public_inbox", "dm_inbox", "search", "keypackage", "favorite", "wiki"],
        },
        signal()
      )
    ).rejects.toThrow("evidence exceeds");
  });

  it("distinguishes existing, empty, missing, verified deleted and unresolved signed blocklists", async () => {
    const cfg = await configuration();
    const blocklist = signedVariant(10006, [["relay", " WSS://Nos.Lol:443/ "]]);
    const empty = signedVariant(10006, [], sourceEvent.created_at + 1);
    const evidence = async (events: SignedEvent[]) => {
      relayFixtures([sourceEvent, ...events]);
      return refreshSourceEvidence(cfg, request, signal());
    };
    cfg.blocklist = {
      state: "present",
      requires_refresh: false,
      event_id: blocklist.id,
      created_at: blocklist.created_at,
    };
    expect(signedBlocklist(await evidence([blocklist]))).toEqual(new Set(["wss://nos.lol/"]));
    expect(signedBlocklist(await evidence([empty, blocklist])).size).toBe(0);
    await expect(evidence([])).rejects.toThrow("current account blocklist");
    cfg.blocklist = { state: "missing", requires_refresh: false };
    expect((await evidence([])).deletedKinds.has(10006)).toBe(false);
    cfg.blocklist = {
      state: "deleted",
      requires_refresh: false,
      event_id: blocklist.id,
      created_at: blocklist.created_at,
    };
    const remove = signedVariant(5, [["e", blocklist.id]]);
    expect((await evidence([blocklist, remove])).deletedKinds.get(10006)).toEqual([remove]);
    await expect(evidence([blocklist])).rejects.toThrow("current account blocklist");
    cfg.blocklist = { state: "unreadable", requires_refresh: false };
    await expect(evidence([])).rejects.toThrow("current account blocklist");
    cfg.blocklist = { state: "incomplete", requires_refresh: false };
    await expect(evidence([])).rejects.toThrow("current account blocklist");
  });

  it("checks canonical event endpoints and delivery destinations independently", () => {
    const blocked = new Set(["wss://nos.lol/"]);
    const event = signedVariant(10002, [["r", " WSS://NOS.LOL:443/ ", "read"]]);
    expect(() => assertPublishableEndpoints(event, [currentRelay], blocked)).toThrow("signed list");
    expect(() =>
      assertPublishableEndpoints(sourceEvent, [" WSS://NOS.LOL:443/ "], blocked)
    ).toThrow("publication destination");
    expect(() => assertPublishableEndpoints(sourceEvent, [currentRelay], blocked)).not.toThrow();
  });
});

describe("bounded relay I/O", () => {
  it("chooses a lower event id at equal timestamps", () => {
    const a = { ...sourceEvent, id: "a".repeat(64) };
    const b = { ...sourceEvent, id: "b".repeat(64) };
    expect([b, a].sort(compareEvents)).toEqual([a, b]);
  });

  it("requires completed source and deletion samples and fails closed on a signed deletion", async () => {
    vi.stubGlobal("WebSocket", ControlledSocket);
    const cfg = await configuration();
    ControlledSocket.handler = (socket, [, subscription]) => {
      socket.receive(["EVENT", subscription, sourceEvent]);
      socket.receive(["CLOSED", subscription, "auth-required: fixture"]);
    };
    await expect(refreshSources(cfg, request, signal())).rejects.toThrow(
      "Fewer than two relay hosts"
    );
    const deletion = signFixture({
      ...sourceEvent,
      kind: 5,
      created_at: sourceEvent.created_at + 1,
      tags: [["e", sourceEvent.id]],
    });
    relayFixtures([sourceEvent, deletion]);
    await expect(refreshSources(cfg, request, signal())).rejects.toThrow("returned a deletion");
  });

  it("does not sign an unsolicited NIP-42 challenge", async () => {
    vi.stubGlobal("WebSocket", ControlledSocket);
    const auth = vi.fn(async () => sourceEvent);
    ControlledSocket.handler = (socket) => {
      socket.receive(["AUTH", "unsolicited"]);
      socket.receive(["OK", sourceEvent.id, true, ""]);
    };
    await expect(
      publishToRelay(sourceEvent, "wss://nos.lol", signal(), auth)
    ).resolves.toMatchObject({ outcome: "accepted" });
    expect(auth).not.toHaveBeenCalled();
  });

  it("distinguishes an authentication rejection and aborts a pending authentication signature", async () => {
    vi.stubGlobal("WebSocket", ControlledSocket);
    const authEvent = signedVariant(22242, [
      ["challenge", "fixture"],
      ["relay", "wss://nos.lol"],
    ]);
    let frameCount = 0;
    ControlledSocket.handler = (socket, [operation]) => {
      frameCount++;
      if (operation === "AUTH")
        socket.receive(["OK", authEvent.id, false, "restricted: auth rejected"]);
      else {
        socket.receive(["AUTH", "fixture"]);
        socket.receive(["OK", sourceEvent.id, false, "auth-required: fixture"]);
      }
    };
    const auth = vi.fn(async () => authEvent);
    await expect(
      publishToRelay(sourceEvent, "wss://nos.lol", signal(), auth)
    ).resolves.toMatchObject({ outcome: "authentication_rejected" });
    expect(frameCount).toBe(2);

    const controller = new AbortController();
    let finish!: (event: SignedEvent) => void;
    let started!: () => void;
    const pending = new Promise<SignedEvent>((resolve) => {
      finish = resolve;
    });
    const requested = new Promise<void>((resolve) => {
      started = resolve;
    });
    const result = publishToRelay(sourceEvent, "wss://nos.lol", controller.signal, () => {
      started();
      return pending;
    });
    await requested;
    const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    finish(authEvent);
    await rejected;
    expect(frameCount).toBe(3);
  });

  it("bounds changed and repeated challenges and checks send authorization again after authentication", async () => {
    vi.stubGlobal("WebSocket", ControlledSocket);
    const authentication = signedVariant(22242, [["challenge", "initial"]]);
    let frames = 0;
    let requests = 0;
    const auth = vi.fn(async () => authentication);
    ControlledSocket.handler = (socket, [operation]) => {
      frames++;
      if (operation === "AUTH") {
        socket.receive(["OK", authentication.id, true, ""]);
        return;
      }
      requests++;
      socket.receive(["AUTH", "initial"]);
      socket.receive(["OK", sourceEvent.id, false, "auth-required: retry"]);
      if (requests === 1) socket.receive(["AUTH", "changed"]);
    };
    await expect(
      publishToRelay(sourceEvent, "wss://nos.lol", signal(), auth)
    ).resolves.toMatchObject({ outcome: "authentication_rejected" });
    expect(auth).toHaveBeenCalledTimes(1);
    expect(frames).toBe(1);

    const allowed = vi
      .fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementationOnce(() => {
        throw new Error("signer changed");
      });
    ControlledSocket.handler = (socket, [operation]) => {
      frames++;
      if (operation === "AUTH") socket.receive(["OK", authentication.id, true, ""]);
      else {
        socket.receive(["AUTH", "initial"]);
        socket.receive(["OK", sourceEvent.id, false, "auth-required: retry"]);
      }
    };
    await expect(
      publishToRelay(sourceEvent, "wss://nos.lol", signal(), auth, allowed)
    ).resolves.toMatchObject({ outcome: "unknown" });
    expect(allowed).toHaveBeenCalledTimes(2);
    expect(frames).toBe(3);
  });

  it("requires an exact OK and distinguishes rejection, authentication, timeout and partial results", async () => {
    vi.stubGlobal("WebSocket", ControlledSocket);
    vi.useFakeTimers();
    ControlledSocket.handler = (socket) => {
      switch (new URL(socket.url).hostname) {
        case "accept.example":
          socket.receive(["OK", sourceEvent.id, true, ""]);
          break;
        case "reject.example":
          socket.receive(["OK", sourceEvent.id, false, "invalid: fixture"]);
          break;
        case "auth.example":
          socket.receive(["AUTH", "test"]);
          break;
        case "ignore.example":
          socket.receive(["OK", "wrong-id", true, ""]);
          break;
      }
    };
    const outcomes = Promise.all(
      ["accept", "reject", "auth", "ignore"].map((host) =>
        publishToRelay(sourceEvent, `wss://${host}.example`, signal())
      )
    );
    await vi.advanceTimersByTimeAsync(5_001);
    expect((await outcomes).map((outcome) => outcome.outcome)).toEqual([
      "accepted",
      "rejected",
      "authentication_required",
      "timeout",
    ]);
  });
});

describe("scoped application contract", () => {
  const requestRoles = ["public_inbox", "public_outbox"];
  const sample = (sources: SignedEvent[] = [], deletions: SignedEvent[] = []): SourceEvidence => ({
    sources,
    deletions,
    completeHosts: 2,
    deletedKinds: new Map(deletions.length ? [[10002, deletions]] : []),
  });

  it("binds first-time consent to a signed sample without a modern source or deletion", async () => {
    const pubkey = fixtureAccounts.legacy;
    const input = { pubkey, roles: requestRoles, allow_create: true };
    const plan = optimizationSchema.parse(await optimize(input));
    const legacy = fixtureLegacy(pubkey);
    expect(() => groupSigningTemplates(plan, input, sample([legacy]), false, now)).toThrow(
      "explicit consent"
    );
    expect(() =>
      groupSigningTemplates(plan, input, sample([legacy], [fixtureDeletion(pubkey)]), true, now)
    ).toThrow("signed source evidence");
    const modern = signFixture({ ...sourceEvent, pubkey });
    expect(() => groupSigningTemplates(plan, input, sample([legacy, modern]), true, now)).toThrow(
      "signed source evidence"
    );
    expect(() =>
      groupSigningTemplates(plan, input, { ...sample([legacy]), completeHosts: 1 }, true, now)
    ).toThrow("Fresh relay evidence");
    expect(groupSigningTemplates(plan, input, sample([legacy]), true, now)).toMatchObject([
      { kind: 10002, pubkey, content: "" },
    ]);
  });

  it("requires matching signed deletion proof and an admissible restoration timestamp", async () => {
    const pubkey = fixtureAccounts.deleted;
    const input = { pubkey, roles: requestRoles, allow_recreate: true };
    const deletion = fixtureDeletion(pubkey);
    const plan = optimizationSchema.parse(await optimize(input));
    expect(() => groupSigningTemplates(plan, input, sample([], [deletion]), false, now)).toThrow(
      "explicit consent"
    );
    expect(() => groupSigningTemplates(plan, input, sample(), true, now)).toThrow(
      "signed source evidence"
    );
    expect(() =>
      groupSigningTemplates(plan, input, sample([], [deletion]), true, deletion.created_at)
    ).toThrow("source timestamp");
    expect(
      groupSigningTemplates(plan, input, sample([], [deletion]), true, now)[0]?.created_at
    ).toBe(now);
  });

  it("rejects a blocked target and a group incorrectly taken from an aggregate", async () => {
    const pubkey = fixtureAccounts.legacy;
    const input = { pubkey, roles: requestRoles, allow_create: true };
    const plan = optimizationSchema.parse(await optimize(input));
    const blocked = signFixture({
      ...sourceEvent,
      pubkey,
      kind: 10006,
      tags: [["relay", nextRelay]],
    });
    expect(() => groupSigningTemplates(plan, input, sample([blocked]), true, now)).toThrow(
      "blocklist"
    );
    expect(() =>
      groupSigningTemplates(plan, { ...input, roles: ["public_inbox"] }, sample(), true, now)
    ).toThrow("scope");
    const failed = structuredClone(plan);
    failed.proposal.event_groups![0]!.constraints_satisfied = false;
    expect(() => groupSigningTemplates(failed, input, sample(), true, now)).toThrow("validate");
  });

  it("keeps paths distinct for publication without letting one host satisfy source quorum twice", async () => {
    const cfg = await configuration();
    const plan = await ready();
    plan.proposal.public_relays!.tags = [
      ["r", "wss://relay.example.com/one", "write"],
      ["r", "wss://relay.example.com/two", "write"],
      ["r", "wss://relay.example.com/two", "write"],
    ];
    const routes = relayTargets(cfg, plan, [
      "wss://relay.example.com/one",
      "wss://relay.example.com/two",
    ]);
    expect(routes.byKind[10002]).toEqual(
      expect.arrayContaining(["wss://relay.example.com/one", "wss://relay.example.com/two"])
    );
    expect(routes.byKind[10002]).toHaveLength(5);
    expect(
      routes.sources.filter((url) => new URL(url).hostname === "relay.example.com")
    ).toHaveLength(1);
  });

  it("uses a positive signed modern observation and keeps an indexed modern list when only a legacy event is returned", async () => {
    const pubkey = fixtureAccounts.legacy;
    const cfg = configurationSchema.parse(await fixture(`/api/v1/profiles/${pubkey}/relay-config`));
    const config = { ...cfg, sources: cfg.sources ?? [] };
    const modern = signFixture({ ...sourceEvent, pubkey, tags: [] });
    expect(accountConfigurationState(config).status).toBe("Legacy public configuration");
    const projected = projectPublicSample(config, sample([modern, fixtureLegacy(pubkey)]));
    expect(accountConfigurationState(projected).status).toBe("Published list is empty");
    expect(projectPublicSample(projected, sample([fixtureLegacy(pubkey)]))).toBe(projected);
  });

  it("keeps a contacts event without relay declarations separate from a published empty list", async () => {
    const pubkey = fixtureAccounts.manual;
    const cfg = configurationSchema.parse(await fixture(`/api/v1/profiles/${pubkey}/relay-config`));
    const config = { ...cfg, sources: cfg.sources ?? [] };
    const contacts = signFixture({
      ...sourceEvent,
      pubkey,
      kind: 3,
      content: "",
      tags: [["p", readOnlyPubkey]],
    });
    const projected = projectPublicSample(config, sample([contacts]));
    const legacy = { state: "no_declaration", event_id: contacts.id };
    expect(projected.account.legacy_public).toBe("missing");
    expect(configurationSchema.parse(projected).public_configuration?.legacy).toMatchObject(legacy);
    expect(projectPublicSample(projected, sample([contacts]))).toBe(projected);

    const input = { ...request, pubkey };
    const plan = await optimize(input);
    const publicConfiguration = { ...projected.public_configuration, legacy };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(Response.json({ ...plan, public_configuration: publicConfiguration }))
    );
    await expect(relayManagerApi.optimize(input, signal())).resolves.toMatchObject({
      public_configuration: { legacy },
    });
  });
});
