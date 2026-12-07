import { describe, expect, it, vi } from "vitest";

import {
  collectContentReferences,
  resolveContentReferences,
} from "@/lib/notes/resolve-content-refs";

import { getProfilesBatch } from "@/lib/api/endpoints/profiles";
import { getEventsBatch } from "@/lib/api/endpoints/notes";
vi.mock("@/lib/api/endpoints/profiles", () => ({ getProfilesBatch: vi.fn() }));
vi.mock("@/lib/api/endpoints/notes", () => ({ getEventsBatch: vi.fn() }));

const PUBKEY = "3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d";
const OTHER = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

describe("collectContentReferences", () => {
  it("includes p-tags only when a bare @handle needs them", () => {
    const withoutHandle = collectContentReferences([
      { content: "plain note", tags: [["p", OTHER]] },
    ]);
    expect(withoutHandle.pubkeys).toEqual([]);

    const withHandle = collectContentReferences([
      {
        content: "Hi @Zapstore",
        tags: [
          ["p", OTHER],
          ["p", PUBKEY],
        ],
      },
    ]);
    expect(withHandle.pubkeys.sort()).toEqual([OTHER, PUBKEY].sort());
  });

  it("collects NIP-08 mention pubkeys without requiring a handle", () => {
    const refs = collectContentReferences([{ content: "Thanks #[0]", tags: [["p", PUBKEY]] }]);
    expect(refs.pubkeys).toEqual([PUBKEY]);
  });
});

it("fetches only uncached references and retains the parent event and its author", async () => {
  const parent = { id: OTHER, pubkey: PUBKEY, content: "parent" };
  const author = { pubkey: PUBKEY, name: "author" };
  vi.mocked(getProfilesBatch).mockResolvedValueOnce([{ pubkey: OTHER, name: "other" }]);
  const result = await resolveContentReferences(
    [
      {
        content: "@reader",
        tags: [
          ["p", PUBKEY],
          ["p", OTHER],
          ["e", OTHER],
        ],
      },
    ],
    { known: { profilesByPubkey: { [PUBKEY]: author }, eventsById: { [OTHER]: parent } } }
  );
  expect(getProfilesBatch).toHaveBeenCalledWith([OTHER], "shortTtl");
  expect(getEventsBatch).not.toHaveBeenCalled();
  expect(result.profilesByPubkey?.[PUBKEY]).toBe(author);
  expect(result.eventsById?.[OTHER]).toBe(parent);
});

it("uses complete events already on the page and still fetches incomplete references", async () => {
  vi.clearAllMocks();
  const present = {
    id: OTHER,
    pubkey: PUBKEY,
    content: "already present",
    tags: [],
    kind: 1,
    created_at: 1,
  };
  const abbreviated = { id: PUBKEY, content: "partial" };
  vi.mocked(getEventsBatch).mockResolvedValueOnce({
    events: [{ ...present, id: PUBKEY }],
    missing: [],
  });
  const result = await resolveContentReferences([
    present,
    abbreviated,
    {
      content: "@reader",
      tags: [
        ["e", OTHER],
        ["e", PUBKEY],
      ],
    },
  ]);
  expect(getEventsBatch).toHaveBeenCalledExactlyOnceWith([PUBKEY], "shortTtl");
  expect(result.eventsById?.[OTHER]).toBe(present);
  expect(result.eventsById?.[PUBKEY]?.content).toBe("already present");
});
