import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/caching/note-section-error", () => ({ notePublicSectionError: vi.fn() }));
import { ApiError } from "@/lib/api/errors";
import { notePublicSectionError } from "@/lib/caching/note-section-error";
import { encodeNevent } from "@/lib/nostr/nip19";

vi.mock("react", async () => {
  const actual = await vi.importActual("react");
  return {
    ...(actual as object),
    cache: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  };
});

vi.mock("@/lib/api/endpoints", () => ({
  getNoteSummary: vi.fn(),
  getThread: vi.fn(),
  getEventAncestors: vi.fn(),
  getEventReplies: vi.fn(),
  getRelatedNotes: vi.fn(),
  getEvent: vi.fn(),
  getEventSeenOn: vi.fn(),
  getEventCounts: vi.fn(),
  getEventComments: vi.fn(),
  getThreadSummary: vi.fn(),
  getThreadActivity: vi.fn(),
}));

vi.mock("@/lib/api/profile-hydration", async (importOriginal) => ({
  ...((await importOriginal()) as Record<string, unknown>),
  fetchEventsById: vi.fn(async () => ({})),
  fetchProfilesByPubkey: vi.fn(async () => ({})),
  listHydratablePubkeys: vi.fn((pubkeys: string[]) => pubkeys),
}));

import {
  getEvent,
  getEventAncestors,
  getEventComments,
  getEventCounts,
  getEventReplies,
  getEventSeenOn,
  getNoteSummary,
  getRelatedNotes,
  getThread,
  getThreadActivity,
  getThreadSummary,
} from "@/lib/api/endpoints";
vi.mock("@/lib/api/endpoints/profiles", () => ({ getProfilesBatch: vi.fn() }));
import { getProfilesBatch } from "@/lib/api/endpoints/profiles";
import { fetchEventsById, fetchProfilesByPubkey } from "@/lib/api/profile-hydration";
import {
  loadNoteFocalData,
  loadNoteThreadData,
  loadNoteComments,
  loadRepliesPage,
  loadNotePageData,
} from "@/lib/notes/load-note-page-data";

const mocked = {
  getNoteSummary: vi.mocked(getNoteSummary),
  getThread: vi.mocked(getThread),
  getEventAncestors: vi.mocked(getEventAncestors),
  getEventReplies: vi.mocked(getEventReplies),
  getRelatedNotes: vi.mocked(getRelatedNotes),
  getEvent: vi.mocked(getEvent),
  getEventSeenOn: vi.mocked(getEventSeenOn),
  getEventCounts: vi.mocked(getEventCounts),
  getEventComments: vi.mocked(getEventComments),
  getThreadSummary: vi.mocked(getThreadSummary),
  getThreadActivity: vi.mocked(getThreadActivity),
};

describe("loadNotePageData", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reuses the focal author and requests no standalone thread sections for a complete bundle", async () => {
    const id = "a".repeat(64);
    const pubkey = "b".repeat(64);
    const author = { pubkey, display_name: "Already loaded" };
    mocked.getThread.mockResolvedValueOnce({
      root: { id, pubkey },
      ancestors: [],
      missing_ancestor_ids: [],
      replies: [],
      next_cursor: "",
    });
    const data = await loadNoteThreadData(id, {}, 0, { profilesByPubkey: { [pubkey]: author } });
    expect(data.authorsByPubkey).toEqual({ [pubkey]: author });
    expect(mocked.getEventAncestors).not.toHaveBeenCalled();
    expect(mocked.getEventReplies).not.toHaveBeenCalled();
    expect(vi.mocked(fetchProfilesByPubkey).mock.calls.every(([keys]) => keys.length === 0)).toBe(
      true
    );
  });

  it("requests a focal summary without activity and marks a partial render", async () => {
    const id = "a".repeat(64);
    mocked.getNoteSummary.mockResolvedValueOnce({ partial: true });
    await loadNoteFocalData(id);
    expect(mocked.getNoteSummary).toHaveBeenCalledWith(id, "shortTtl", {
      includeActivity: false,
      includeReportCount: true,
      explicitLookupStatus: true,
    });
    expect(notePublicSectionError).toHaveBeenCalledWith("note_summary", "upstream_partial");
  });

  it("passes the share reference on both exact note requests with a canonical ID", async () => {
    const id = "a".repeat(64);
    const nevent = encodeNevent({ id, relays: ["wss://relay.example"] })!;
    mocked.getNoteSummary.mockResolvedValueOnce({});
    await loadNoteFocalData(id, nevent);
    expect(mocked.getNoteSummary).toHaveBeenCalledWith(
      id,
      "requestTime",
      expect.objectContaining({ nevent, explicitLookupStatus: true })
    );
    expect(mocked.getEvent).toHaveBeenCalledWith(id, "requestTime", {
      nevent,
      explicitLookupStatus: true,
    });
  });

  it("defers alternate and related reads while the primary relay lookup is unavailable", async () => {
    const id = "a".repeat(64);
    const unavailable = new ApiError({
      status: 503,
      code: "lookup_unavailable",
      path: `/api/v1/notes/${id}/summary`,
      message: "",
    });
    mocked.getNoteSummary.mockRejectedValueOnce(unavailable);

    const data = await loadNotePageData(id, { view: "full" });

    expect(data.errorMessage).toContain("relay lookup is temporarily unavailable");
    expect(mocked.getEvent).not.toHaveBeenCalled();
    expect(mocked.getThread).not.toHaveBeenCalled();
    expect(mocked.getEventCounts).not.toHaveBeenCalled();
    expect(mocked.getEventSeenOn).not.toHaveBeenCalled();
    expect(notePublicSectionError).toHaveBeenCalledExactlyOnceWith("note_summary", unavailable);
  });

  it("honors summary Retry-After before canonical or optional work", async () => {
    const id = "a".repeat(64);
    mocked.getNoteSummary.mockRejectedValueOnce(
      new ApiError({ status: 429, path: "", message: "", retryAfter: "12" })
    );
    const page = await loadNotePageData(id, { view: "full", replies_cursor: "more" });
    expect(page.focal).toBeUndefined();
    expect(page.errorMessage).toContain("12 seconds");
    for (const fn of [
      mocked.getEvent,
      mocked.getEventCounts,
      mocked.getEventSeenOn,
      mocked.getThread,
      mocked.getRelatedNotes,
      mocked.getThreadSummary,
      mocked.getThreadActivity,
      fetchProfilesByPubkey,
    ])
      expect(fn).not.toHaveBeenCalled();
    expect(notePublicSectionError).toHaveBeenCalledExactlyOnceWith(
      "note_summary",
      expect.objectContaining({ status: 429 })
    );
  });

  it.each([404, 503])(
    "runs canonical recovery before optional calls after a projection 404 (%i)",
    async (status) => {
      const id = "a".repeat(64);
      mocked.getNoteSummary.mockRejectedValueOnce(
        new ApiError({ status: 404, path: "", message: "" })
      );
      mocked.getEvent.mockRejectedValueOnce(
        new ApiError({
          status,
          path: "",
          message: "",
          code: status === 503 ? "lookup_unavailable" : "not_found",
        })
      );

      const page = await loadNotePageData(id, { view: "full" });

      expect(page.focal).toBeUndefined();
      expect(mocked.getEvent).toHaveBeenCalledTimes(1);
      expect(mocked.getEventCounts).not.toHaveBeenCalled();
      expect(mocked.getEventSeenOn).not.toHaveBeenCalled();
      if (status === 503) {
        expect(mocked.getThread).not.toHaveBeenCalled();
        expect(page.errorMessage).toContain("temporarily unavailable");
      } else {
        expect(mocked.getThread).toHaveBeenCalledTimes(1);
        expect(notePublicSectionError).toHaveBeenCalledWith(
          "note_event",
          expect.objectContaining({ status: 404 })
        );
      }
    }
  );

  it("recovers a readable canonical note when the summary projection is absent", async () => {
    const id = "a".repeat(64);
    const note = { id, pubkey: "b".repeat(64), content: "still readable", kind: 1, created_at: 20 };
    mocked.getNoteSummary.mockRejectedValueOnce(
      new ApiError({ status: 404, path: "", message: "" })
    );
    mocked.getEvent.mockResolvedValueOnce({ event: note });
    const data = await loadNoteFocalData(id);
    expect(data.focal).toEqual(note);
    expect(mocked.getEvent).toHaveBeenCalledBefore(mocked.getEventSeenOn);
    expect(mocked.getEvent).toHaveBeenCalledBefore(mocked.getEventCounts);
  });

  it("defers ancestors and paginated replies when the thread returns 429", async () => {
    mocked.getThread.mockRejectedValueOnce(new ApiError({ status: 429, path: "", message: "" }));
    const page = await loadNoteThreadData("a".repeat(64), { replies_cursor: "more" }, 10);
    expect(page.deferThreadEnrichment && page.repliesReadFailed).toBe(true);
    expect(mocked.getEventAncestors).not.toHaveBeenCalled();
    expect(mocked.getEventReplies).not.toHaveBeenCalled();
    expect(notePublicSectionError).toHaveBeenCalledExactlyOnceWith(
      "note_thread",
      expect.objectContaining({ status: 429 })
    );
  });

  it("respects backoff even on a typed temporary focus failure", async () => {
    mocked.getThread.mockRejectedValueOnce(
      new ApiError({
        status: 503,
        code: "lookup_unavailable",
        retryAfter: "60",
        path: "",
        message: "",
      })
    );
    const page = await loadNoteThreadData("a".repeat(64), {});
    expect(page.deferThreadEnrichment).toBe(true);
    expect(mocked.getEventAncestors).not.toHaveBeenCalled();
    expect(mocked.getEventReplies).not.toHaveBeenCalled();
  });

  it("does not fan out conversation recovery after an origin 503", async () => {
    mocked.getThread.mockRejectedValueOnce(
      new ApiError({ status: 503, code: "overloaded", path: "", message: "" })
    );
    const page = await loadNoteThreadData("a".repeat(64), { replies_cursor: "more" }, 10);
    expect(page.deferThreadEnrichment && page.repliesReadFailed).toBe(true);
    expect(mocked.getEventAncestors).not.toHaveBeenCalled();
    expect(mocked.getEventReplies).not.toHaveBeenCalled();
  });

  it.each([
    [{ reaction_count: 0, reaction_breakdown: [], trusted_engagement_share: null }, false],
    [{ reaction_count: 0, reaction_breakdown: [], trusted_engagement_share: 0.25 }, false],
    [{ reaction_count: 0 }, true],
    [{ reaction_count: 0, reaction_breakdown: [] }, true],
    [{ reaction_count: 1, reaction_breakdown: [], trusted_engagement_share: null }, true],
  ] as const)(
    "uses the detail fallback only when the summary is incomplete: %o",
    async (counts, fallback) => {
      const id = "a".repeat(64);
      mocked.getNoteSummary.mockResolvedValue({
        counts,
        note: { id, pubkey: "b".repeat(64), content: "readable", kind: 1, created_at: 20 },
      });
      await loadNoteFocalData(id);
      expect(mocked.getEventCounts).toHaveBeenCalledTimes(fallback ? 1 : 0);
    }
  );

  it("assembles a happy-path note page from summary and thread payloads", async () => {
    const eventId = "a".repeat(64);
    const note = {
      id: eventId,
      pubkey: "b".repeat(64),
      kind: 1,
      created_at: 1_700_000_000,
      content: "hello from nostr",
    };

    mocked.getNoteSummary.mockResolvedValue({
      note,
      author: { profile: { pubkey: note.pubkey, display_name: "Ada" } },
      counts: { reply_count: 2 },
      provenance: { relays: ["wss://relay.example"] },
    });
    mocked.getThread.mockResolvedValue({
      root: note,
      ancestors: [],
      replies: [{ ...note, id: "c".repeat(64), content: "reply" }],
    });
    mocked.getEventAncestors.mockResolvedValue({ ancestors: [] });
    mocked.getEventReplies.mockResolvedValue({
      replies: [{ ...note, id: "c".repeat(64), content: "reply" }],
      next_cursor: "next-replies",
    });
    mocked.getRelatedNotes.mockResolvedValue({ related: [] });
    mocked.getEventCounts.mockResolvedValue({
      reaction_count: 3,
      reaction_breakdown: [{ content: "+", count: 2 }],
    });

    const data = await loadNotePageData(eventId, {});

    expect(data.errorMessage).toBe("");
    expect(data.focal?.id).toBe(eventId);
    expect(data.replies).toHaveLength(1);
    expect(data.repliesNextCursor).toBe("next-replies");
    expect(data.resolvedAuthor?.display_name).toBe("Ada");
    expect(mocked.getEvent).not.toHaveBeenCalled();
    expect(mocked.getEventSeenOn).not.toHaveBeenCalled();
    expect(mocked.getEventCounts).toHaveBeenCalledWith(eventId, "shortTtl");
  });

  it("uses a complete native thread and requests only the replies on a cursor page", async () => {
    const id = "a".repeat(64);
    mocked.getThread.mockResolvedValue({
      ancestors: [],
      missing_ancestor_ids: ["missing"],
      replies: [{ id: "first" }],
      next_cursor: "page2",
    });
    const first = await loadNoteThreadData(id, {});
    expect(first.replies.map((r) => r.id)).toEqual(["first"]);
    expect(first.missingAncestorIds).toEqual(["missing"]);
    expect(first.repliesNextCursor).toBe("page2");
    expect(mocked.getEventAncestors).not.toHaveBeenCalled();
    expect(mocked.getEventReplies).not.toHaveBeenCalled();
    mocked.getEventReplies.mockResolvedValueOnce({ replies: [{ id: "second" }] });
    const second = await loadNoteThreadData(id, { replies_cursor: "page2" });
    expect(second.replies.map((r) => r.id)).toEqual(["second"]);
    expect(second.repliesNextCursor).toBeUndefined();
    expect(mocked.getEventAncestors).not.toHaveBeenCalled();
    expect(mocked.getEventReplies).toHaveBeenCalledTimes(1);
  });

  it("resolves mentions on a replies cursor page using authors already loaded", async () => {
    const author = { pubkey: "b".repeat(64), name: "Ada" };
    const id = "a".repeat(64);
    mocked.getEventReplies.mockResolvedValueOnce({
      replies: [
        {
          id: "c".repeat(64),
          pubkey: author.pubkey,
          content: "Hi #[0]",
          tags: [["p", author.pubkey]],
        },
      ],
      next_cursor: "page3",
    });
    vi.mocked(fetchProfilesByPubkey).mockResolvedValueOnce({ [author.pubkey]: author });
    const data = await loadRepliesPage(id, "page2");
    expect(mocked.getEventReplies).toHaveBeenCalledWith(id, "shortTtl", { cursor: "page2" });
    expect(data.repliesNextCursor).toBe("page3");
    expect(data.contentResolution.profilesByPubkey?.[author.pubkey]).toBe(author);
    expect(getProfilesBatch).not.toHaveBeenCalled();
  });

  it("checks a contradictory empty bundle and prevents caching a failed reply read", async () => {
    const id = "a".repeat(64);
    mocked.getThread.mockResolvedValue({
      ancestors: [],
      missing_ancestor_ids: [],
      replies: [],
      next_cursor: undefined,
    });
    await loadNoteThreadData(id, {}, 0);
    expect(mocked.getEventReplies).not.toHaveBeenCalled();
    mocked.getEventReplies.mockResolvedValueOnce({
      replies: [{ id: "found" }],
      next_cursor: "more",
    });
    const recovered = await loadNoteThreadData(id, {}, 63);
    expect(recovered.replies.map((r) => r.id)).toEqual(["found"]);
    expect(recovered.repliesNextCursor).toBe("more");
    expect(notePublicSectionError).not.toHaveBeenCalled();
    mocked.getEventReplies.mockRejectedValueOnce(new Error("API 429"));
    const partial = await loadNoteThreadData(id, {}, 63);
    expect(partial.repliesReadFailed).toBe(true);
    expect(notePublicSectionError).toHaveBeenCalledExactlyOnceWith(
      "thread_replies",
      expect.any(Error)
    );
  });

  it("uses a matching complete summary author and hydrates sparse metadata", async () => {
    const id = "a".repeat(64),
      pubkey = "b".repeat(64);
    const note = { id, pubkey, kind: 1, created_at: 10, content: "hello" };
    const author = { pubkey, display_name: "Ada", picture: "https://images.example/ada" };
    mocked.getNoteSummary.mockResolvedValue({ note, author: { profile: author } });
    expect((await loadNoteFocalData(id)).resolvedAuthor).toEqual(author);
    expect(fetchProfilesByPubkey).not.toHaveBeenCalled();
    mocked.getNoteSummary.mockResolvedValue({
      note,
      author: { profile: { pubkey, display_name: "Ada" } },
    });
    vi.mocked(fetchProfilesByPubkey).mockResolvedValueOnce({ [pubkey]: author });
    expect((await loadNoteFocalData(id)).resolvedAuthor?.picture).toBe(author.picture);
    expect(fetchProfilesByPubkey).toHaveBeenCalledWith([pubkey], "shortTtl");
  });

  it("skips the counts request when the summary already includes a reaction breakdown", async () => {
    const eventId = "a".repeat(64);
    mocked.getNoteSummary.mockResolvedValue({
      note: {
        id: eventId,
        pubkey: "b".repeat(64),
        kind: 1,
        created_at: 1_700_000_000,
        content: "hello",
      },
      counts: { reply_count: 1 },
      reaction_breakdown: [{ content: "❤️", count: 1 }],
      provenance: { relays: ["wss://relay.example"] },
    });
    mocked.getThread.mockResolvedValue({ replies: [] });
    mocked.getEventReplies.mockResolvedValue({ replies: [] });
    mocked.getRelatedNotes.mockResolvedValue({ related: [] });

    await loadNotePageData(eventId, {});

    expect(mocked.getEventCounts).not.toHaveBeenCalled();
  });

  it("surfaces a user-facing error when the primary note surfaces fail", async () => {
    mocked.getNoteSummary.mockRejectedValue(new Error("API 500: upstream failed"));
    mocked.getThread.mockRejectedValue(new Error("API 500: upstream failed"));
    mocked.getEventAncestors.mockRejectedValue(new Error("API 500: ancestors failed"));
    mocked.getEventReplies.mockRejectedValue(new Error("API 500: replies failed"));
    mocked.getRelatedNotes.mockResolvedValue({ related: [] });
    mocked.getEvent.mockRejectedValue(new Error("API 500: event failed"));
    mocked.getEventSeenOn.mockRejectedValue(new Error("API 500: seen-on failed"));
    mocked.getEventCounts.mockRejectedValue(new Error("API 500: counts failed"));

    const data = await loadNotePageData("d".repeat(64), {});

    expect(data.focal).toBeUndefined();
    expect(data.errorMessage.length).toBeGreaterThan(0);
  });
});

describe("loadNoteComments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fills engagement counters when the comments payload omits them", async () => {
    const eventId = "a".repeat(64);
    const commentId = "c".repeat(64);
    mocked.getEventComments.mockResolvedValue({
      comments: [
        {
          id: commentId,
          pubkey: "b".repeat(64),
          kind: 1111,
          content: "hi",
          created_at: 1,
        },
      ],
    });
    mocked.getEventCounts.mockResolvedValue({
      reply_count: 2,
      reaction_count: 4,
      repost_count: 0,
      zap_count: 1,
      zap_msats: 1000,
    });

    const page = await loadNoteComments(eventId);

    expect(page.comments).toHaveLength(1);
    expect(page.comments[0]?.reply_count).toBe(2);
    expect(page.comments[0]?.reaction_count).toBe(4);
    expect(page.comments[0]?.zap_count).toBe(1);
    expect(mocked.getEventCounts).toHaveBeenCalledWith(commentId, "shortTtl");
  });

  it("batches missing comment counters and retains the detailed reaction fallback", async () => {
    const comments = ["c", "d"].map((k) => ({
      id: k.repeat(64),
      pubkey: "b".repeat(64),
      kind: 1111,
      content: "hi",
      created_at: 1,
    }));
    mocked.getEventComments.mockResolvedValue({ comments });
    vi.mocked(fetchEventsById).mockResolvedValueOnce(
      Object.fromEntries(
        comments.map((comment, i) => [
          comment.id,
          {
            ...comment,
            reply_count: 3,
            reaction_count: i,
            zap_count: 0,
            repost_count: 0,
            zap_msats: 0,
          },
        ])
      )
    );
    mocked.getEventCounts.mockResolvedValueOnce({
      reaction_count: 1,
      reply_count: 3,
      reaction_breakdown: [{ content: "+", count: 1 }],
    });
    const data = await loadNoteComments("a".repeat(64));
    expect(fetchEventsById).toHaveBeenCalledWith(
      comments.map((c) => c.id),
      "shortTtl"
    );
    expect(mocked.getEventCounts).toHaveBeenCalledTimes(1);
    expect(mocked.getEventCounts).toHaveBeenCalledWith(comments[1]?.id, "shortTtl");
    expect(data.comments.map((c) => c.reply_count)).toEqual([3, 3]);
    expect(data.comments[1]?.reaction_breakdown).toEqual([{ content: "+", count: 1 }]);
  });

  it("keeps counters already attached to a comment", async () => {
    mocked.getEventComments.mockResolvedValue({
      comments: [
        {
          id: "c".repeat(64),
          pubkey: "b".repeat(64),
          kind: 1111,
          content: "hi",
          created_at: 1,
          reply_count: 5,
        },
      ],
    });

    const page = await loadNoteComments("a".repeat(64));

    expect(page.comments[0]?.reply_count).toBe(5);
    expect(mocked.getEventCounts).not.toHaveBeenCalled();
  });
});
