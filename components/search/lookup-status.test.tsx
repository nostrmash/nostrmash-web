import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SearchResults } from "@/components/search/search-results";
import { getSearch } from "@/lib/api/endpoints/search";

const key = "a".repeat(64);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(["notes", "profiles"] as const)("exact %s search", (tab) => {
  function serve(status: number, code: string) {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ [tab]: [], total: 0 }))
      .mockResolvedValueOnce(
        Response.json(
          { error: { code, message: "private diagnostic" } },
          { status, headers: { "cache-control": "no-store" } }
        )
      );
    vi.stubGlobal("fetch", upstream);
    return upstream;
  }

  it("renders a retry instead of an empty page when the direct lookup is unavailable", async () => {
    const upstream = serve(503, "lookup_unavailable");
    const html = renderToStaticMarkup(await SearchResults({ query: { q: key, tab } }));
    expect(html).toContain("The relay lookup is temporarily unavailable");
    expect(html).toContain("Try again");
    expect(html).not.toContain("No matches");
    expect(html).not.toContain("private diagnostic");
    expect(upstream).toHaveBeenCalledTimes(2);
    const [url, options] = upstream.mock.calls[1]!;
    expect(new URL(String(url)).searchParams.get("lookup_status")).toBe("explicit");
    expect(options?.cache).toBe("no-store");
  });

  it("retains a native 404 as an empty result", async () => {
    const upstream = serve(404, "not_found");
    const result = await getSearch({ q: key, tab }, "requestTime");
    expect(result[tab]).toEqual([]);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it.each([
    [429, "rate_limited"],
    [500, "internal_error"],
    [404, "unknown_route"],
  ] as const)("does not turn a %i %s into a miss or retry it", async (status, code) => {
    const upstream = serve(status, code);
    await expect(getSearch({ q: key, tab }, "requestTime")).rejects.toMatchObject({ status, code });
    expect(upstream).toHaveBeenCalledTimes(2);
  });
});

describe("exact combined search", () => {
  it.each(["notes", "profiles"])(
    "does not claim a miss when %s is unavailable",
    async (surface) => {
      const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(
        Response.json({
          include: ["suggest"],
          events: [],
          profiles: [],
          total: 0,
          section_totals: { notes: 0, profiles: 0 },
          surface_errors: { [surface]: "lookup_unavailable", other: "private diagnostic" },
        })
      );
      vi.stubGlobal("fetch", upstream);
      const html = renderToStaticMarkup(await SearchResults({ query: { q: key, tab: "all" } }));
      expect(html).toContain("The search could not finish");
      expect(html).not.toContain("No matches");
      expect(html).not.toContain("About 0");
      expect(html).not.toContain("private diagnostic");
      expect(upstream).toHaveBeenCalledTimes(1);
    }
  );

  it("preserves a successful result when the other lookup is unavailable", async () => {
    const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({
        include: ["suggest"],
        events: [],
        profiles: [{ pubkey: key, display_name: "Ada" }],
        surface_errors: { notes: "lookup_unavailable", profiles: "private diagnostic" },
      })
    );
    vi.stubGlobal("fetch", upstream);
    const result = await getSearch({ q: key, tab: "all" }, "requestTime");
    expect(result.direct_profile?.pubkey).toBe(key);
    expect(result.surface_errors).toEqual({ notes: "Notes search failed." });
    expect(JSON.stringify(result)).not.toContain("private diagnostic");
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
