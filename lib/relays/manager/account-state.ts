import type { RelayConfig } from "@/lib/api/schemas/relay-manager";
import {
  deletesRelayEvent,
  indexedRelaySource,
  observedListRoles,
  type SourceEvidence,
} from "./apply";
import { normalizeRelayEndpoint, secureSocketUrl } from "./identity";
import { roleRelaysFromTags } from "./presentation";

export const primaryRoles = ["public_inbox", "public_outbox", "dm_inbox", "search"] as const;

// Used only for unsigned drafts and direct public relay discovery during an outage.
export function unavailableRelayIndex(pubkey: string): RelayConfig {
  return {
    algorithm: "relay-intel-v1",
    score_version: "relay-score-v1",
    optimizer_version: "relay-opt-v3",
    tie_break: "lower_event_id",
    tie_break_note: "",
    generated_at: new Date(0).toISOString(),
    account: {
      pubkey,
      roles: [],
      relay_sets: [],
      modern_public: "missing",
      legacy_public: "missing",
    },
    sources: [],
    note: "Index unavailable",
  };
}

export function accountConfigurationState({
  account,
  sources,
  public_configuration: evidence,
}: RelayConfig) {
  const modern = sources.find((source) => source.kind === 10002 && !source.d_tag);
  const modernState = evidence?.modern.state ?? account.modern_public;
  const legacyState = evidence?.legacy.state ?? sources.find(({ kind }) => kind === 3)?.status;
  const legacyUnreadable = legacyState === "unreadable" || legacyState === "incomplete";
  const validModern = modernState === "present" || modernState === "empty";
  const historicalWarning = legacyUnreadable ? "Historical relay data is unavailable." : undefined;
  if (evidence?.modern.state === "deleted" || modern?.status === "deleted")
    return {
      status: "Deleted public list",
      description:
        "NostrMash found a deletion for this public relay list. Check the deletion and review a new list if you want to restore it.",
      action: "Review restoration",
      scope: "recreation",
    } as const;
  if (evidence?.modern.state === "unreadable" || modern?.status === "unreadable")
    return {
      status: "Public list unreadable",
      description:
        "The signed public relay list could not be read. You can refresh or inspect the available relay evidence.",
      action: "Preview recommendations",
      scope: "replacement",
    } as const;
  if (
    modernState === "incomplete" ||
    (!validModern && !legacyUnreadable && evidence?.next_operation === "refresh") ||
    (modern && !["current", "missing"].includes(modern.status)) ||
    (modern?.requires_refresh &&
      (account.modern_public !== "missing" || modern.status !== "missing")) ||
    account.roles.some((role) => role.role.startsWith("public_") && role.truncated)
  )
    return {
      status: "Public list needs a refresh",
      description:
        "We couldn’t confirm the latest relay list. Check signed public lists before applying changes.",
      action: "Preview recommendations",
      scope: "replacement",
    } as const;
  if (modernState === "empty")
    return {
      status: "Published list is empty",
      description:
        "This account published an empty public relay list. The empty list takes precedence over any older relay settings.",
      action: "Optimize my relays",
      scope: "replacement",
      historicalWarning,
    } as const;
  if (modernState === "present")
    return {
      status: "Modern public list",
      description: "Apps use your public relay list to find your posts and send you public events.",
      action: "Optimize my relays",
      scope: "replacement",
      historicalWarning,
    } as const;
  if (legacyUnreadable)
    return {
      status: "Legacy migration evidence incomplete",
      description:
        "The historical relay list could not be read. Refresh or check signed public lists before starting migration.",
      action: "Preview recommendations",
      scope: "replacement",
    } as const;
  if (account.modern_public === "client_side")
    return {
      status: "Client-side configuration",
      description: "Open your Nostr client to view encrypted configuration.",
      action: "Preview recommendations",
      scope: "replacement",
    } as const;
  return account.legacy_public === "present"
    ? ({
        status: "Legacy public configuration",
        description:
          "Your account uses an older relay-list format. Upgrading helps modern Nostr apps find your posts and send you public events. Your existing follows will remain unchanged.",
        action: "Upgrade my relays",
        scope: "creation",
      } as const)
    : ({
        status: "Public list undiscovered",
        description:
          "We couldn’t find a published relay list for this account. Your Nostr apps may still be using locally configured relays.",
        action: "Set up my relays",
        scope: "creation",
      } as const);
}

export function projectPublicSample(config: RelayConfig, evidence: SourceEvidence): RelayConfig {
  const indexedModern = indexedRelaySource(config, 10002);
  const indexedLegacy = indexedRelaySource(config, 3);

  function observed(kind: number, indexed: typeof indexedModern) {
    const candidate = evidence.sources.find((event) => event.kind === kind);
    if (
      candidate?.id === indexed.id &&
      candidate &&
      ["current", "present", "empty", "no_declaration"].includes(indexed.status) &&
      !indexed.requiresRefresh
    ) {
      const roles =
        kind === 10002
          ? ["public_inbox", "public_outbox"]
          : [observedListRoles[kind]].filter(Boolean);
      if (
        roles.every((role) => {
          const signed = roleRelaysFromTags(role!, kind, candidate.tags)
            .map((url) => normalizeRelayEndpoint(url) ?? url)
            .sort();
          const projected =
            config.account.roles
              .find((entry) => entry.role === role)
              ?.relays.map(({ url }) => normalizeRelayEndpoint(url) ?? url)
              .sort() ?? [];
          return JSON.stringify(signed) === JSON.stringify(projected);
        })
      )
        return;
    }
    if (!candidate || !indexed.id || indexed.id === candidate.id) return candidate;
    const newer =
      indexed.createdAt &&
      (candidate.created_at > indexed.createdAt ||
        (candidate.created_at === indexed.createdAt && candidate.id < indexed.id));
    const indexedDeleted =
      indexed.createdAt &&
      evidence.completeHosts >= 2 &&
      evidence.deletions.some((proof) =>
        deletesRelayEvent(
          {
            ...candidate,
            id: indexed.id!,
            created_at: indexed.createdAt!,
          },
          proof
        )
      );
    return newer || indexedDeleted ? candidate : undefined;
  }

  const modern = observed(10002, indexedModern);
  const legacy = observed(3, indexedLegacy);
  const deleted = evidence.completeHosts >= 2 && evidence.deletedKinds.has(10002);
  const legacyDeleted = evidence.completeHosts >= 2 && evidence.deletedKinds.has(3);
  const supplemental = Object.entries(observedListRoles).flatMap(([rawKind, role]) => {
    const kind = Number(rawKind);
    const event = observed(kind, indexedRelaySource(config, kind));
    const removed = evidence.completeHosts >= 2 && evidence.deletedKinds.has(kind);
    if (!event && !removed) return [];
    const relays = event
      ? [
          ...new Set(
            roleRelaysFromTags(role, kind, event.tags).map(
              (url) => normalizeRelayEndpoint(url) ?? url
            )
          ),
        ].map((url) => ({
          url,
          public_safe: Boolean(secureSocketUrl(url)),
          source_kind: kind,
          source_event_id: event.id,
          created_at: event.created_at,
          declaration_source: "signed_relay_sample",
        }))
      : [];
    return [
      {
        kind,
        entry: {
          role,
          availability: event
            ? relays.length
              ? ("present" as const)
              : ("empty" as const)
            : ("missing" as const),
          relays,
          ...(event
            ? { event_id: event.id, created_at: event.created_at, source: "signed_relay_sample" }
            : {}),
        },
        evidence: {
          kind,
          status: removed ? ("deleted" as const) : ("current" as const),
          requires_refresh: false,
          ...(event
            ? { canonical_event_id: event.id, canonical_created_at: event.created_at }
            : {}),
        },
      },
    ];
  });
  const legacyWithoutDeclaration = legacy && !legacy.content.trim().startsWith("{");
  const legacyDeclarations =
    legacy && !legacyDeleted && !legacyWithoutDeclaration
      ? legacyMemberships(legacy.content)
      : undefined;
  const legacyAvailability =
    legacyDeleted || legacyWithoutDeclaration
      ? "missing"
      : legacyDeclarations
        ? legacyDeclarations.length
          ? "present"
          : "empty"
        : config.account.legacy_public;
  const legacyState = legacyDeleted
    ? "deleted"
    : legacyWithoutDeclaration
      ? "no_declaration"
      : legacy && !legacyDeclarations
        ? "unreadable"
        : legacyDeclarations
          ? legacyAvailability
          : (config.public_configuration?.legacy.state ?? legacyAvailability);
  const modernRelays = (role: string) => [
    ...new Set(
      roleRelaysFromTags(role, 10002, modern?.tags ?? []).flatMap((value) => {
        const relay = normalizeRelayEndpoint(value);
        return relay ? [relay] : [];
      })
    ),
  ];
  const modernAvailability = modern
    ? primaryRoles.slice(0, 2).some((role) => modernRelays(role).length)
      ? "present"
      : "empty"
    : deleted
      ? "missing"
      : config.account.modern_public;
  const keepModern =
    !modern &&
    !deleted &&
    (indexedModern.status !== "missing" || config.account.modern_public !== "missing");
  const keepIndexedRoles = keepModern || (!modern && !deleted && !legacy && !legacyDeleted);
  if (!modern && !deleted && !legacy && !legacyDeleted && !supplemental.length) return config;
  const active = modern ?? (legacyDeclarations ? legacy : undefined);
  const roles = keepIndexedRoles
    ? config.account.roles
    : [
        ...config.account.roles.filter(({ role }) => !role.startsWith("public_")),
        ...(["public_inbox", "public_outbox"] as const).map((role) => {
          const expected = role === "public_inbox" ? "read" : "write";
          const declarations =
            active?.kind === 10002
              ? modernRelays(role).map((url) => ({
                  url,
                  marker: undefined,
                }))
              : (legacyDeclarations ?? []).filter(({ marker }) => !marker || marker === expected);
          const relays = active
            ? declarations.map(({ url, marker }) => ({
                url,
                marker,
                public_safe: Boolean(secureSocketUrl(url)),
                source_kind: active.kind,
                source_event_id: active.id,
                created_at: active.created_at,
                declaration_source: active.kind === 3 ? "legacy" : "nip65",
              }))
            : [];
          return {
            role,
            relays,
            availability: active
              ? relays.length
                ? ("present" as const)
                : ("empty" as const)
              : ("missing" as const),
            ...(active
              ? {
                  event_id: active.id,
                  created_at: active.created_at,
                  source: active.kind === 3 ? "legacy" : "nip65",
                }
              : {}),
          };
        }),
      ];
  return {
    ...config,
    account: {
      ...config.account,
      roles: [
        ...roles.filter(({ role }) => !supplemental.some(({ entry }) => entry.role === role)),
        ...supplemental.map(({ entry }) => entry),
      ],
      modern_public: modernAvailability,
      legacy_public: legacyAvailability,
      ...(modern && !deleted && modernRelays("public_outbox").length
        ? { keypackage_discovery: "nip65_outbox" }
        : {}),
    },
    sources: [
      ...config.sources.filter(
        ({ kind }) =>
          (kind !== 10002 || (!modern && !deleted)) &&
          (kind !== 3 || (!legacy && !legacyDeleted)) &&
          !supplemental.some((entry) => entry.kind === kind)
      ),
      ...supplemental.map(({ evidence: source }) => source),
      ...(legacy || legacyDeleted
        ? [
            {
              kind: 3,
              status: legacyDeleted
                ? ("deleted" as const)
                : legacyState === "unreadable"
                  ? ("unreadable" as const)
                  : ("current" as const),
              requires_refresh: false,
              ...(legacy
                ? { canonical_event_id: legacy.id, canonical_created_at: legacy.created_at }
                : {}),
            },
          ]
        : []),
      ...(modern || deleted
        ? [
            {
              kind: 10002,
              status: deleted ? ("deleted" as const) : ("current" as const),
              requires_refresh: false,
              ...(modern
                ? { canonical_event_id: modern.id, canonical_created_at: modern.created_at }
                : {}),
            },
          ]
        : []),
    ],
    public_configuration: config.public_configuration && {
      modern:
        modern || deleted
          ? {
              state: deleted ? "deleted" : modernAvailability,
              ...(modern ? { event_id: modern.id, created_at: modern.created_at } : {}),
            }
          : config.public_configuration.modern,
      legacy:
        legacy || legacyDeleted
          ? {
              state: legacyState,
              ...(legacy ? { event_id: legacy.id, created_at: legacy.created_at } : {}),
            }
          : config.public_configuration.legacy,
      effective_source: keepModern
        ? config.public_configuration.effective_source
        : active?.kind === 10002
          ? "modern"
          : active
            ? "legacy"
            : legacyState === "unreadable"
              ? "unknown"
              : "none",
      next_operation: keepModern
        ? config.public_configuration.next_operation
        : deleted
          ? "recreation"
          : active?.kind === 10002
            ? "replacement"
            : legacyState === "unreadable"
              ? "refresh"
              : "creation",
      migration: keepModern
        ? config.public_configuration.migration
        : legacyState === "unreadable" && !modern
          ? "source_uncertain"
          : active?.kind === 3 && legacyDeclarations?.length
            ? "recommended"
            : "not_needed",
    },
  };
}

function legacyMemberships(content: string) {
  try {
    const value: unknown = JSON.parse(content);
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    return Object.entries(value).flatMap(([raw, entry]) => {
      const url = normalizeRelayEndpoint(raw);
      const read = entry?.read === true;
      const write = entry?.write === true;
      return url && (read || write)
        ? [{ url, marker: read && write ? undefined : read ? "read" : "write" }]
        : [];
    });
  } catch {
    return;
  }
}
