import { useState, type ReactNode } from "react";

import { Disclosure } from "@/components/ui/disclosure";
import { primaryRoles } from "@/lib/relays/manager/account-state";
import type { DraftRole, RelayDraft } from "@/lib/relays/manager/draft";

export const membershipLabels: Record<DraftRole, string> = {
  public_inbox: "Inbox",
  public_outbox: "Outbox",
  dm_inbox: "Direct messages",
  search: "Search",
};

const explanations: Record<DraftRole, string> = {
  public_inbox: "Where other Nostr users can find relays for sending you public events.",
  public_outbox: "Where other users can find your published posts.",
  dm_inbox: "Where compatible apps can send you encrypted direct messages.",
  search: "Relays that help compatible apps search Nostr content.",
};

export function MembershipHelp() {
  return (
    <Disclosure title="What do the relay roles mean?">
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        {primaryRoles.map((role) => (
          <div key={role}>
            <dt className="text-ink font-medium">{membershipLabels[role]}</dt>
            <dd className="text-ink-muted">{explanations[role]}</dd>
          </div>
        ))}
      </dl>
    </Disclosure>
  );
}

export function RelayMemberships({
  value,
  label = "Relay memberships",
  editable,
  disabled,
  excluded = [],
  actions,
}: {
  value: RelayDraft;
  label?: string;
  editable?: (url: string, role: DraftRole) => void;
  disabled?: boolean;
  excluded?: string[];
  actions?: (url: string) => ReactNode;
}) {
  const [filter, setFilter] = useState<DraftRole | "all">("all");
  const urls = [...new Set(Object.values(value).flat())].sort();
  const endpoints = [...new Set([...urls, ...excluded])].sort();
  const shown =
    !editable && filter !== "all"
      ? endpoints.filter((url) => value[filter].includes(url))
      : endpoints;
  const counts = [
    { label: "Unique relays", count: urls.length },
    ...primaryRoles.map((role) => ({ label: membershipLabels[role], count: value[role].length })),
  ];

  return (
    <div className="min-w-0 space-y-3">
      <dl className="border-edge grid grid-cols-3 gap-x-3 gap-y-3 rounded-xl border px-3 py-3 sm:grid-cols-5 sm:px-5">
        {counts.map(({ label, count }) => (
          <div key={label} className="flex flex-col-reverse gap-0.5">
            <dt className="text-ink-muted text-xs">{label}</dt>
            <dd className="text-ink text-xl leading-none font-semibold tabular-nums sm:text-2xl">
              {count}
            </dd>
          </div>
        ))}
      </dl>
      {!editable && endpoints.length > 10 ? (
        <label className="text-ink-soft flex flex-wrap items-center gap-2 text-sm">
          Show relays for
          <select
            className="bg-surface text-ink border-edge min-h-11 rounded-lg border px-3"
            value={filter}
            onChange={(event) => setFilter(event.target.value as DraftRole | "all")}
          >
            <option value="all">All roles</option>
            {primaryRoles.map((role) => (
              <option key={role} value={role}>
                {membershipLabels[role]}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {shown.length ? (
        <div
          role="table"
          aria-label={label}
          className="border-edge divide-edge divide-y rounded-xl border"
        >
          <div
            role="row"
            className="bg-surface-raised/60 text-ink-muted hidden grid-cols-[minmax(0,1fr)_repeat(4,minmax(4rem,0.3fr))] gap-2 rounded-t-xl px-4 py-2.5 text-xs font-medium sm:grid"
          >
            <span role="columnheader">Relay address</span>
            {primaryRoles.map((role) => (
              <span role="columnheader" key={role} className="text-center">
                {membershipLabels[role]}
              </span>
            ))}
          </div>
          {shown.map((url) => (
            <div
              role="row"
              key={url}
              className="grid grid-cols-4 items-center gap-x-2 gap-y-0 px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_repeat(4,minmax(4rem,0.3fr))] sm:px-4"
            >
              <span
                role="rowheader"
                className="text-ink col-span-4 py-1 font-mono text-xs break-all sm:col-span-1 sm:text-sm"
              >
                {url}
              </span>
              {primaryRoles.map((role) => {
                const checked = value[role].includes(url);
                if (editable)
                  return (
                    <span role="cell" key={role} className="flex justify-center">
                      <label className="text-ink-soft flex min-h-11 w-full cursor-pointer flex-col items-center justify-center gap-1 text-center text-xs">
                        <input
                          type="checkbox"
                          className="accent-accent size-4"
                          aria-label={`${membershipLabels[role]} for ${url}`}
                          checked={checked}
                          disabled={disabled || excluded.includes(url)}
                          onChange={() => editable(url, role)}
                        />
                        <span className="sm:sr-only">{membershipLabels[role]}</span>
                      </label>
                    </span>
                  );
                return (
                  <span
                    role="cell"
                    key={role}
                    className={
                      checked ? "col-span-1 flex justify-center" : "hidden sm:block sm:text-center"
                    }
                  >
                    {checked ? (
                      <span className="text-ink-soft inline-flex items-center gap-1 text-center text-xs">
                        <span aria-hidden="true" className="text-accent-ink font-bold">
                          ✓
                        </span>
                        <span className="sm:sr-only">{membershipLabels[role]}</span>
                      </span>
                    ) : (
                      <>
                        <span className="text-ink-muted" aria-hidden="true">
                          –
                        </span>
                        <span className="sr-only">
                          No {membershipLabels[role].toLowerCase()} membership
                        </span>
                      </>
                    )}
                  </span>
                );
              })}
              {actions ? (
                <div role="cell" className="col-span-full">
                  {actions(url)}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-ink-muted py-2 text-sm">
          {filter === "all"
            ? "No relay addresses are available to show."
            : "No relays serve this role."}
        </p>
      )}
    </div>
  );
}
