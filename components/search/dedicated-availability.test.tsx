import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SearchResults } from "@/components/search/search-results";
import { getSearch } from "@/lib/api/endpoints/search";

const key = "a".repeat(64);
afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(["notes", "profiles"] as const)("dedicated %s", (tab) => {
  function serve(response: Response, unavailable = true) {
    const upstream = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json(
          {
            [tab]: [],
            total: 0,
            total_is_estimate: false,
            surface_errors: unavailable ? { [tab]: "lookup_unavailable" } : undefined,
          },
          { headers: { "cache-control": "no-store" } }
        )
      )
      .mockResolvedValueOnce(response);
    vi.stubGlobal("fetch", upstream);
    return upstream;
  }

  it.each([404, 503])("keeps partial search visible after a direct %i", async (status) => {
    const upstream = serve(
      Response.json(
        {
          error: {
            code: status === 404 ? "not_found" : "lookup_unavailable",
            message: "private diagnostic",
          },
        },
        { status, headers: { "cache-control": "no-store" } }
      )
    );
    const html = renderToStaticMarkup(await SearchResults({ query: { q: key, tab } }));
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(html.includes("No matches")).toBe(false);
    expect(html.includes("private diagnostic")).toBe(false);
    expect(html.includes("Try again")).toBe(true);
    expect(html.includes("About 0")).toBe(false);
  });

  it.each([true, false])(
    "preserves a direct hit without claiming zero results (marked %s)",
    async (unavailable) => {
      const direct =
        tab === "notes"
          ? {
              event: {
                id: key,
                pubkey: "b".repeat(64),
                created_at: 1700000000,
                tags: [],
                kind: 1,
                content: "Recovered note",
              },
            }
          : { pubkey: key, display_name: "Recovered profile" };
      const upstream = serve(Response.json(direct), unavailable);
      const data = await getSearch({ q: key, tab }, "requestTime");
      expect(data[tab]).toHaveLength(1);
      expect(data.total).toBeUndefined();
      expect(data.totals_source).toBe("page");
      expect(data.section_totals?.[tab]).toBe(1);
      expect(upstream).toHaveBeenCalledTimes(2);
    }
  );
});
