import type { OptimizeRequest, RelayConfig, RelayPlan } from "@/lib/api/schemas/relay-manager";
import { primaryRoles } from "./account-state";
import { proposalEvents } from "./apply";
import { normalizeRelayEndpoint } from "./identity";
import { roleLabel, roleRelaysFromTags } from "./presentation";

export type DraftRole = (typeof primaryRoles)[number];
export type RelayDraft = Record<DraftRole, string[]>;

export function rebaseDraft(base: RelayDraft, edits: RelayDraft, current: RelayDraft): RelayDraft {
  const result = { ...current };
  for (const role of primaryRoles) {
    const removed = new Set(base[role].filter((url) => !edits[role].includes(url)));
    const added = edits[role].filter((url) => !base[role].includes(url));
    result[role] = normalize([...current[role].filter((url) => !removed.has(url)), ...added]);
  }
  return result;
}

const normalize = (urls: string[]) =>
  [...new Set(urls.map((url) => normalizeRelayEndpoint(url) ?? url))].sort();

export function currentDraft(config: RelayConfig): RelayDraft {
  return {
    public_inbox: configured("public_inbox"),
    public_outbox: configured("public_outbox"),
    dm_inbox: configured("dm_inbox"),
    search: configured("search"),
  };

  function configured(role: DraftRole) {
    if (role.startsWith("public_") && config.account.modern_public === "empty") return [];
    return normalize(
      config.account.roles.find((entry) => entry.role === role)?.relays.map(({ url }) => url) ?? []
    );
  }
}

export function proposedDraft(plan: RelayPlan, config: RelayConfig) {
  const draft = currentDraft(config);
  for (const role of primaryRoles) {
    const selection = plan.roles.find((entry) => entry.role === role)?.selection.selected;
    if (selection) draft[role] = normalize(selection.map(({ url }) => url));
  }
  return draft;
}

export function draftChanges(draft: RelayDraft, config: RelayConfig) {
  const base = currentDraft(config);
  const changed = primaryRoles.filter((role) => !sameRelaySet(draft[role], base[role]));
  if (
    config.account.modern_public === "missing" &&
    (!changed.length || changed.some((role) => role.startsWith("public_"))) &&
    (draft.public_inbox.length || draft.public_outbox.length)
  ) {
    return primaryRoles.filter((role) => role.startsWith("public_") || changed.includes(role));
  }
  return changed;
}

const sameRelaySet = (actual: string[], expected: string[]) =>
  JSON.stringify(normalize(actual)) === JSON.stringify(normalize(expected));

export function assertExactDraft(plan: RelayPlan, request: OptimizeRequest) {
  if (!request.desired_relays) return;
  for (const [role, desired] of Object.entries(request.desired_relays)) {
    const selected = plan.roles.find((entry) => entry.role === role)?.selection.selected;
    const event = proposalEvents(plan).find((event) =>
      role.startsWith("public_")
        ? event.kind === 10002
        : event.kind === (role === "dm_inbox" ? 10050 : 10007)
    );
    if (
      !selected ||
      !sameRelaySet(
        selected.map(({ url }) => url),
        desired
      ) ||
      (event && !sameRelaySet(roleRelaysFromTags(role, event.kind, event.tags ?? []), desired))
    ) {
      throw new Error(
        `The service could not validate the exact ${roleLabel(role)} draft. Review the relay addresses and requirements.`
      );
    }
  }
}
