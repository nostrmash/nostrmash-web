import { useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { RelayConfig } from "@/lib/api/schemas/relay-manager";
import { primaryRoles } from "@/lib/relays/manager/account-state";
import {
  currentDraft,
  draftChanges,
  rebaseDraft,
  type DraftRole,
  type RelayDraft,
} from "@/lib/relays/manager/draft";
import { normalizeRelayEndpoint, secureSocketUrl } from "@/lib/relays/manager/identity";
import { relayHost, roleLabel } from "@/lib/relays/manager/presentation";
import { selectClass } from "./constraints-form";
import { MembershipHelp, RelayMemberships } from "./relay-memberships";

const destinations = [...primaryRoles, "both"] as const;
type Destination = (typeof destinations)[number];
type Editor = {
  draft: RelayDraft;
  base: RelayDraft;
  pinned: string[];
  excluded: string[];
  restoreRoles?: DraftRole[];
};

const rolesFor = (role: Destination) =>
  role === "both" ? (["public_inbox", "public_outbox"] as const) : [role];

export function RelayDraftEditor({
  config,
  seed,
  busy,
  canValidate,
  onEdit,
  onPreview,
}: {
  config: RelayConfig;
  seed?: Editor;
  busy: boolean;
  canValidate: boolean;
  onEdit: (editor: Editor) => void;
  onPreview: (editor: Editor) => void;
}) {
  const [history, setHistory] = useState<Editor[]>(() => {
    const base = currentDraft(config);
    return [seed ?? { draft: base, base, pinned: [], excluded: [] }];
  });
  const [input, setInput] = useState("");
  const [destination, setDestination] = useState<Destination>("public_outbox");
  const [error, setError] = useState("");
  const latest = history.at(-1)!;
  const base = currentDraft(config);
  const draft = rebaseDraft(latest.base, latest.draft, base);
  for (const role of latest.restoreRoles ?? []) draft[role] = latest.draft[role];
  const editor = { ...latest, draft, base };
  const { pinned, excluded } = editor;
  const blocked = new Set(
    config.account.roles
      .find((role) => role.role === "blocked")
      ?.relays.map(({ url }) => normalizeRelayEndpoint(url))
  );

  function edit(next: Editor) {
    setError("");
    setHistory((previous) => [...previous.slice(-19), next]);
    onEdit(next);
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = secureSocketUrl(input);
    if (!url)
      return setError(
        "Enter a public wss:// relay address without credentials, queries or fragments."
      );
    if (blocked.has(url)) return setError("This relay is on the account’s blocklist.");
    const next = { ...draft };
    for (const role of rolesFor(destination)) next[role] = [...new Set([...next[role], url])];
    edit({ ...editor, draft: next, excluded: excluded.filter((value) => value !== url) });
    setInput("");
  }

  function remove(url: string, exclude: boolean) {
    const next = { ...draft };
    for (const role of primaryRoles) next[role] = next[role].filter((value) => value !== url);
    edit({
      ...editor,
      draft: next,
      pinned: pinned.filter((value) => value !== url),
      excluded: exclude ? [...excluded, url] : excluded.filter((value) => value !== url),
    });
  }

  function toggle(url: string, role: DraftRole) {
    const has = draft[role].includes(url);
    edit({
      ...editor,
      draft: {
        ...draft,
        [role]: has ? draft[role].filter((value) => value !== url) : [...draft[role], url],
      },
      pinned:
        has && primaryRoles.filter((item) => draft[item].includes(url)).length === 1
          ? pinned.filter((value) => value !== url)
          : pinned,
      excluded: excluded.filter((value) => value !== url),
    });
  }

  return (
    <div className="space-y-4">
      <p className="text-ink-muted text-sm">
        {editor.restoreRoles?.length
          ? "Review the previous relay list against the current configuration. Restoring it requires a new signature."
          : "These edits are a draft. Pin or exclude a relay to guide your next recommendation."}
      </p>
      <form
        className="grid items-end gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,auto)_auto]"
        onSubmit={add}
      >
        <label className="block space-y-1 text-sm">
          <span>Relay address</span>
          <Input
            value={input}
            placeholder="wss://relay.example.com"
            inputMode="url"
            className="max-sm:text-base"
            disabled={busy}
            autoCapitalize="none"
            maxLength={2048}
            spellCheck={false}
            onChange={(event) => setInput(event.target.value)}
          />
        </label>
        <label className="min-w-0 space-y-1 text-sm">
          <span>Add to</span>
          <select
            className={selectClass}
            value={destination}
            disabled={busy}
            onChange={(event) => setDestination(event.target.value as Destination)}
          >
            {destinations.map((role) => (
              <option key={role} value={role}>
                {role === "both" ? "Public inbox and outbox" : roleLabel(role)}
              </option>
            ))}
          </select>
        </label>
        <Button type="submit" variant="secondary" disabled={busy}>
          Add relay
        </Button>
      </form>
      {error ? (
        <p role="alert" className="text-ink-soft text-sm">
          {error}
        </p>
      ) : null}
      <RelayMemberships
        value={draft}
        label="Draft relay memberships"
        editable={toggle}
        disabled={busy}
        excluded={excluded}
        actions={(url) => (
          <div className="flex flex-wrap items-center gap-2 pt-1.5">
            {!excluded.includes(url) ? (
              <>
                <Button
                  size="sm"
                  variant="chip"
                  disabled={busy}
                  aria-pressed={pinned.includes(url)}
                  aria-label={`${pinned.includes(url) ? "Unpin" : "Pin"} ${relayHost(url)}`}
                  onClick={() =>
                    edit({
                      ...editor,
                      pinned: pinned.includes(url)
                        ? pinned.filter((value) => value !== url)
                        : [...pinned, url],
                    })
                  }
                >
                  {pinned.includes(url) ? "Unpin" : "Pin"}
                </Button>
                <Button
                  size="sm"
                  variant="chip"
                  disabled={busy}
                  aria-label={`Exclude ${relayHost(url)}`}
                  onClick={() => remove(url, true)}
                >
                  Exclude
                </Button>
              </>
            ) : (
              <span className="text-ink-muted self-center text-xs">Excluded</span>
            )}
            <Button
              size="sm"
              variant="chip"
              disabled={busy}
              aria-label={`Remove ${relayHost(url)}`}
              onClick={() => remove(url, false)}
            >
              Remove
            </Button>
          </div>
        )}
      />
      <MembershipHelp />
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={busy || history.length < 2}
          onClick={() => {
            const previous = history.at(-2);
            if (!previous) return;
            setHistory(history.slice(0, -1));
            onEdit(previous);
          }}
        >
          Undo change
        </Button>
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => edit({ draft: base, base, pinned: [], excluded: [] })}
        >
          Reset to current configuration
        </Button>
      </div>
      <Button
        className="w-full sm:w-auto"
        disabled={busy || !canValidate || !draftChanges(draft, config).length}
        onClick={() => onPreview(editor)}
      >
        Validate draft
      </Button>
      {!canValidate ? (
        <p className="text-ink-muted text-sm">
          You can edit this draft while validation is unavailable. Refresh the configuration to
          validate it before signing.
        </p>
      ) : null}
    </div>
  );
}

export type { Editor };
