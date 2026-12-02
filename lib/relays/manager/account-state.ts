import type { RelayConfig } from "@/lib/api/schemas/relay-manager";
import type { SourceEvidence } from "./apply";
import { normalizeRelayEndpoint, secureSocketUrl } from "./identity";
import { roleRelaysFromTags } from "./presentation";

export const primaryRoles = ["public_inbox", "public_outbox", "dm_inbox", "search"] as const;

export function accountConfigurationState({
  account,
  sources,
  public_configuration: evidence,
}: RelayConfig) {
  const modern = sources.find((source) => source.kind === 10002 && !source.d_tag);
  if (evidence?.modern.state === "deleted" || modern?.status === "deleted")
    return {
      status: "Deleted public list",
      description:
        "The index found a deletion for your public relay list. Restoring it requires a separate review.",
      action: "Review restoration",
      scope: "recreation",
    } as const;
  if (
    evidence?.modern.state === "unreadable" ||
    evidence?.legacy.state === "unreadable" ||
    modern?.status === "unreadable"
  )
    return {
      status: "Public list unreadable",
      description:
        "The signed public relay list could not be read. You can refresh or inspect the available relay evidence.",
      action: "Preview recommendations",
      scope: "replacement",
    } as const;
  if (
    evidence?.next_operation === "refresh" ||
    (modern && !["current", "missing"].includes(modern.status)) ||
    (modern?.requires_refresh &&
      (account.modern_public !== "missing" || modern.status !== "missing")) ||
    account.roles.some((role) => role.role.startsWith("public_") && role.truncated)
  )
    return {
      status: "Public list needs a refresh",
      description: "The indexed public relay list may be out of date or incomplete.",
      action: "Preview recommendations",
      scope: "replacement",
    } as const;
  if ((evidence?.modern.state ?? account.modern_public) === "empty")
    return {
      status: "Published list is empty",
      description: "Your published relay list is empty.",
      action: "Optimize my relays",
      scope: "replacement",
    } as const;
  if ((evidence?.modern.state ?? account.modern_public) === "present")
    return {
      status: "Modern public list",
      description: "Your account publishes a modern inbox and outbox relay list.",
      action: "Optimize my relays",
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
          "Your account uses a legacy relay configuration. Set up modern inbox and outbox relays.",
        action: "Upgrade my relay configuration",
        scope: "creation",
      } as const)
    : ({
        status: "Public list undiscovered",
        description:
          "No public relay list found. Your Nostr client may still have locally configured relays.",
        action: "Set up my relays",
        scope: "creation",
      } as const);
}

export function projectPublicSample(config: RelayConfig, evidence: SourceEvidence): RelayConfig {
  const modern = evidence.sources.find(({ kind }) => kind === 10002);
  const legacy = evidence.sources.find(({ kind }) => kind === 3);
  const deleted = evidence.deletedKinds.has(10002);
  if (!modern && !legacy && !deleted) return config;
  const indexedModern = config.public_configuration?.modern;
  if (
    !deleted &&
    ((!modern && config.account.modern_public !== "missing") ||
      (modern && indexedModern?.created_at && modern.created_at < indexedModern.created_at) ||
      (modern &&
        indexedModern?.created_at === modern.created_at &&
        indexedModern.event_id &&
        indexedModern.event_id < modern.id))
  )
    return config;
  const legacyDeclarations =
    legacy && !evidence.deletedKinds.has(3) ? legacyMemberships(legacy.content) : [];
  const legacyAvailability =
    legacy && !evidence.deletedKinds.has(3)
      ? legacyDeclarations.length
        ? "present"
        : "empty"
      : "missing";
  const modernAvailability =
    modern && !deleted
      ? primaryRoles.slice(0, 2).some((role) => roleRelaysFromTags(role, 10002, modern.tags).length)
        ? "present"
        : "empty"
      : "missing";
  const active =
    modern && !deleted ? modern : legacy && !evidence.deletedKinds.has(3) ? legacy : undefined;
  const roles = [
    ...config.account.roles.filter(({ role }) => !role.startsWith("public_")),
    ...(["public_inbox", "public_outbox"] as const).map((role) => {
      const expected = role === "public_inbox" ? "read" : "write";
      const declarations =
        active?.kind === 10002
          ? roleRelaysFromTags(role, active.kind, active.tags).map((url) => ({
              url,
              marker: undefined,
            }))
          : legacyDeclarations.filter(({ marker }) => !marker || marker === expected);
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
      roles,
      modern_public: modernAvailability,
      legacy_public: legacyAvailability,
      ...(modern && !deleted ? { keypackage_discovery: "nip65_outbox" } : {}),
    },
    sources: [
      ...config.sources.filter(({ kind }) => kind !== 3 && kind !== 10002),
      ...(modern || deleted
        ? [
            {
              kind: 10002,
              status: deleted ? ("deleted" as const) : ("current" as const),
              requires_refresh: false,
              ...(modern ? { canonical_event_id: modern.id } : {}),
            },
          ]
        : []),
    ],
    public_configuration: config.public_configuration && {
      modern: {
        state: deleted ? "deleted" : modernAvailability,
        ...(modern ? { event_id: modern.id, created_at: modern.created_at } : {}),
      },
      legacy: {
        state: legacyAvailability,
        ...(legacy ? { event_id: legacy.id, created_at: legacy.created_at } : {}),
      },
      effective_source: active?.kind === 10002 ? "modern" : active ? "legacy" : "none",
      next_operation: deleted ? "recreation" : active?.kind === 10002 ? "replacement" : "creation",
      migration: active?.kind === 3 && legacyDeclarations.length ? "recommended" : "not_needed",
    },
  };
}

function legacyMemberships(content: string) {
  try {
    const value: unknown = JSON.parse(content);
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    return Object.entries(value).flatMap(([raw, entry]) => {
      const url = normalizeRelayEndpoint(raw);
      const read = entry?.read === true;
      const write = entry?.write === true;
      return url && (read || write)
        ? [{ url, marker: read && write ? undefined : read ? "read" : "write" }]
        : [];
    });
  } catch {
    return [];
  }
}
