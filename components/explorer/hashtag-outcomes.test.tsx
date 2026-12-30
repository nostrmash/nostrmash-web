import { renderToReadableStream } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import HashtagPage from "@/app/hashtags/[hashtag]/(overview)/page";
import HashtagNotesPage from "@/app/hashtags/[hashtag]/notes/page";
import { SERIES_EMPTY_MESSAGE } from "@/lib/stats/surface-display";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function render(overview: boolean) {
  const params = Promise.resolve({ hashtag: "sunrise" });
  const page = overview
    ? await HashtagPage({ params })
    : await HashtagNotesPage({ params, searchParams: Promise.resolve({}) });
  const stream = await renderToReadableStream(page);
  await stream.allReady;
  return new Response(stream).text();
}

function serve(
  fail: string[],
  failure: "challenge" | "not_found" | "unknown_route" | "internal_error" = "internal_error",
  detail = {}
) {
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    const path = new URL(String(url)).pathname;
    if (fail.some((part) => path.endsWith("/" + part))) {
      return failure === "challenge"
        ? new Response("private diagnostic", {
            status: 403,
            headers: { "cf-mitigated": "challenge" },
          })
        : Response.json(
            { error: { code: failure, message: "private diagnostic" } },
            { status: failure === "internal_error" ? 503 : 404 }
          );
    }
    if (path.endsWith("/sunrise")) return Response.json({ hashtag: "sunrise", ...detail });
    return Response.json({ hashtag: "sunrise", series: [], notes: [], related: [] });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

describe("hashtag sections", () => {
  it("reports exhausted challenges without claiming that the topic is empty", async () => {
    const fetcher = serve(["notes", "related", "history"], "challenge");
    const html = await render(true);
    expect(fetcher).toHaveBeenCalledTimes(10);
    expect(html).not.toContain("private diagnostic");
    expect(html).not.toContain("No notes were returned");
    expect(html).not.toContain("No related hashtags");
    expect(html).not.toContain(SERIES_EMPTY_MESSAGE);
    expect(html).toContain("Hashtag history could not be loaded.");
    expect(html).toContain("Notes are unavailable.");
    expect(html).toContain("Related hashtags are unavailable.");
  });

  it("keeps the successful sections when only notes fail", async () => {
    serve(["notes"]);
    const html = await render(true);
    expect(html).toContain("Hashtag notes lookup failed.");
    expect(html).not.toContain("No notes were returned");
    expect(html).toContain("No related hashtags");
    expect(html).toContain(SERIES_EMPTY_MESSAGE);
  });

  it("keeps the standalone notes error distinct from an empty page", async () => {
    const fetcher = serve(["notes"]);
    const html = await render(false);
    expect(html).toContain("Hashtag notes lookup failed.");
    expect(html).not.toContain("No notes were returned");
    expect(html).not.toContain("private diagnostic");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("uses related topics from the detail response during a partial failure", async () => {
    serve(["related"], "internal_error", { related: ["morning"] });
    const html = await render(true);
    expect(html).toContain("morning");
    expect(html).not.toContain("Related hashtags are unavailable.");
    expect(html).toContain("Related hashtags lookup failed.");
  });

  it.each([true, false])(
    "distinguishes a confirmed missing hashtag, overview %s",
    async (overview) => {
      serve(["notes"], "not_found");
      const html = await render(overview);
      expect(html).toContain("This hashtag was not found in the index.");
      expect(html).not.toContain("Hashtag notes lookup failed.");
      expect(html).not.toContain("Notes are unavailable.");
    }
  );

  it("does not interpret an unrelated 404 as a missing hashtag", async () => {
    serve(["notes"], "unknown_route");
    const html = await render(false);
    expect(html).toContain("Hashtag notes lookup failed.");
    expect(html).not.toContain("not found in the index");
  });

  it.each([true, false])("preserves successful empty notes, overview %s", async (overview) => {
    serve([]);
    expect(await render(overview)).toContain("No notes were returned");
  });
});
