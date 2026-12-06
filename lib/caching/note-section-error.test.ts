import { describe, expect, it } from "vitest";

import { ApiError } from "@/lib/api/errors";
import { notePublicSectionError, sectionFailureCategory } from "./note-section-error";
import { markSectionError, takeSectionError } from "./section-error-signal";

describe("notePublicSectionError", () => {
  it("does nothing when the render has no request", async () => {
    await notePublicSectionError();
    expect(takeSectionError("missing")).toBeUndefined();
  });
  it("keeps the first specific failure when a panel also signals it", () => {
    markSectionError("first");
    markSectionError("first", { section: "thread_replies", category: "rate_limited" });
    markSectionError("first");
    expect(takeSectionError("first")).toEqual({
      section: "thread_replies",
      category: "rate_limited",
    });
    expect(takeSectionError("first")).toBeUndefined();
  });

  it.each([
    [404, "not_found"],
    [429, "rate_limited"],
    [503, "upstream_5xx"],
    [504, "timeout"],
  ])("classifies status %s", (status, category) => {
    expect(
      sectionFailureCategory(
        new ApiError({ status: Number(status), path: "/private", message: "private" })
      )
    ).toBe(category);
  });
  it("classifies timeouts and edge challenges without logging error text", () => {
    expect(sectionFailureCategory(new Error("Request timed out after 8000ms"))).toBe("timeout");
    expect(
      sectionFailureCategory(
        new ApiError({
          status: 403,
          code: "upstream_challenged",
          path: "/private",
          message: "private",
        })
      )
    ).toBe("upstream_challenged");
  });
});
