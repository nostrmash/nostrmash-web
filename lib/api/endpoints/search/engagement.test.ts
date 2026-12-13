import { beforeEach, describe, expect, it, vi } from "vitest";

import { lookupNoteWithEngagement, withSearchEngagementCounts } from "./engagement";

vi.mock("@/lib/api/endpoints/notes", () => ({
  getEventCounts: vi.fn(),
  getEventCountsBatch: vi.fn(async () => null),
  getEventsBatch: vi.fn(),
  getNoteSummary: vi.fn(),
}));

import {
  getEventCounts,
  getEventCountsBatch,
  getEventsBatch,
  getNoteSummary,
} from "@/lib/api/endpoints/notes";

const mocked = {
  getEventCounts: vi.mocked(getEventCounts),
  getNoteSummary: vi.mocked(getNoteSummary),
};

describe("withSearchEngagementCounts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("skips count fetches when notes already include engagement fields", async () => {
    const notes = [{ id: "a".repeat(64), reply_count: 3, reaction_count: 1 }];
    const out = await withSearchEngagementCounts(notes, "requestTime");
    expect(out).toEqual(notes);
    expect(mocked.getEventCounts).not.toHaveBeenCalled();
  });

  it("fills multiple sparse cards in one batch without replacing search highlights", async () => {
    const ids = ["a".repeat(64), "b".repeat(64)];
    const notes = ids.map((id) => ({ id, content: "search excerpt" }));
    vi.mocked(getEventsBatch).mockResolvedValueOnce({
      events: ids.map((id) => ({ id, content: "full note", reply_count: 0, quote_count: 2 })),
      missing: [],
    });
    const result = await withSearchEngagementCounts(notes, "requestTime");
    expect(getEventsBatch).toHaveBeenCalledWith(ids, "requestTime");
    expect(getEventCounts).not.toHaveBeenCalled();
    expect(result.map((n) => [n.content, n.reply_count, n.quote_count])).toEqual([
      ["search excerpt", 0, 2],
      ["search excerpt", 0, 2],
    ]);
  });

  it("keeps an explicit missing count row without escalating to individual requests", async () => {
    const ids = ["a".repeat(64), "b".repeat(64)];
    const notes = ids.map((id) => ({ id, content: "excerpt" }));
    vi.mocked(getEventCountsBatch).mockResolvedValueOnce(
      new Map([[ids[0]!, { counts: { reply_count: 7, repost_count: 0 } }]])
    );
    const result = await withSearchEngagementCounts(notes, "requestTime");
    expect(result.map((note) => note.reply_count)).toEqual([7, undefined]);
    expect(result[0]?.repost_count).toBe(0);
    expect(result[0]?.reaction_count).toBeUndefined();
    expect(getEventCounts).not.toHaveBeenCalled();
    expect(getEventsBatch).not.toHaveBeenCalled();
  });

  it("hydrates missing engagement fields from /counts", async () => {
    mocked.getEventCounts.mockResolvedValue({
      reply_count: 4,
      reaction_count: 2,
      repost_count: 1,
      zap_count: 0,
      counts: { reply_count: 4, reaction_count: 2, repost_count: 1, zap_count: 0 },
    });
    const note = { id: "b".repeat(64), content: "hello" };
    const out = await withSearchEngagementCounts([note], "shortTtl");
    expect(mocked.getEventCounts).toHaveBeenCalledWith(note.id, "shortTtl");
    expect(out[0]?.reply_count).toBe(4);
    expect(out[0]?.reaction_count).toBe(2);
  });
});

describe("lookupNoteWithEngagement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns note summary with applied engagement counts", async () => {
    const id = "c".repeat(64);
    mocked.getNoteSummary.mockResolvedValue({
      note: { id, content: "lookup" },
      counts: { reply_count: 9, reaction_count: 5, repost_count: 2, zap_count: 1 },
      summary: { reply_count: 9 },
    });
    const note = await lookupNoteWithEngagement(id, "shortTtl");
    expect(note?.id).toBe(id);
    expect(note?.reply_count).toBe(9);
    expect(note?.reaction_count).toBe(5);
  });

  it("does not return kind 3 contact lists as notes", async () => {
    const id = "d".repeat(64);
    mocked.getNoteSummary.mockResolvedValue({
      note: { id, kind: 3, content: "" },
      counts: {},
      summary: {},
    });
    await expect(lookupNoteWithEngagement(id, "shortTtl")).resolves.toBeNull();
  });
});
