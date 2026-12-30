import { afterEach, describe, expect, it, vi } from "vitest";

import { notePublicSectionError } from "@/lib/caching/note-section-error";
import { loadNoteThreadData } from "./load-note-page-data";

vi.mock("@/lib/caching/note-section-error", () => ({ notePublicSectionError: vi.fn() }));

const id = "ab".repeat(32);
const thread = "/api/v1/threads/" + id;
const requested = thread + "?lookup_status=explicit";

function simulate(outcomes: Array<"temporary" | "missing" | "ready">) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push(url.pathname + url.search);
    if (url.pathname === thread) {
      const outcome = outcomes.shift();
      if (outcome === "ready")
        return Response.json({
          event_id: id,
          ancestors: [],
          missing_ancestor_ids: [],
          replies: [],
          next_cursor: null,
        });
      const unavailable =
        outcome === "temporary" && url.searchParams.get("lookup_status") === "explicit";
      return Response.json(
        { error: { code: unavailable ? "lookup_unavailable" : "not_found" } },
        { status: unavailable ? 503 : 404, headers: { "cache-control": "no-store" } }
      );
    }
    if (url.pathname.endsWith("/ancestors")) return Response.json({ ancestors: [] });
    if (url.pathname.endsWith("/replies"))
      return Response.json({ replies: [], next_cursor: "following" });
    throw new Error("unexpected follow-up");
  });
  return calls;
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("native thread availability", () => {
  it("keeps a temporary focus failure out of the empty thread path and permits a later refresh", async () => {
    const calls = simulate(["temporary", "ready"]);
    const failed = await loadNoteThreadData(id, {});
    expect(failed.deferThreadEnrichment).toBe(false);
    expect(failed.focusUnavailable).toBe(true);
    expect(failed.repliesNextCursor).toBe("following");
    expect(failed.repliesReadFailed).toBe(false);
    expect(failed.errorMessage).toBeTruthy();
    expect(notePublicSectionError).toHaveBeenCalledExactlyOnceWith(
      "note_thread",
      expect.objectContaining({ status: 503, code: "lookup_unavailable" })
    );
    const first = [
      requested,
      "/api/v1/events/" + id + "/ancestors",
      "/api/v1/events/" + id + "/replies",
    ];
    expect(calls).toEqual(first);
    const fresh = await loadNoteThreadData(id, {});
    expect(fresh.deferThreadEnrichment).toBe(false);
    expect(fresh.repliesReadFailed).toBe(false);
    expect(fresh.focusUnavailable).toBe(false);
    expect(calls).toEqual([...first, requested]);
  });

  it("keeps the existing individual lookups and reply cursor on a missing thread", async () => {
    const calls = simulate(["missing"]);
    const page = await loadNoteThreadData(id, { replies_cursor: "page2" });
    expect(page.deferThreadEnrichment).toBe(false);
    expect(page.repliesNextCursor).toBe("following");
    expect(calls).toEqual([
      requested,
      "/api/v1/events/" + id + "/ancestors",
      "/api/v1/events/" + id + "/replies?cursor=page2",
    ]);
  });
});
