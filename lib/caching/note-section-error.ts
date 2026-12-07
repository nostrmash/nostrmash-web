import { headers } from "next/headers";
import { unstable_rethrow } from "next/navigation";

import { isApiError, isApiTimeoutError } from "@/lib/api/errors";
import {
  SECTION_ERROR_REQUEST_HEADER,
  markSectionError,
  type SectionFailure,
} from "@/lib/caching/section-error-signal";

export function sectionFailureCategory(error: unknown): SectionFailure["category"] {
  if (error === "upstream_partial") return "upstream_partial";
  if (isApiError(error)) {
    if (error.code === "upstream_challenged") return "upstream_challenged";
    if (error.status === 404) return "not_found";
    if (error.status === 429) return "rate_limited";
    if (error.status === 408 || error.status === 504) return "timeout";
    if (error.status >= 500) return "upstream_5xx";
    if (error.status >= 400) return "upstream_4xx";
  }
  return isApiTimeoutError(error) ? "timeout" : "unknown";
}

/**
 * Record that this response rendered the failed-section panel.
 * `headers()` throws during static prerender; the page still renders.
 * Next's own control-flow errors are rethrown so a prerender can still bail out.
 */
export async function notePublicSectionError(
  section?: SectionFailure["section"],
  error?: unknown
): Promise<void> {
  try {
    const headerList = await headers();
    const requestId = headerList.get(SECTION_ERROR_REQUEST_HEADER);
    if (requestId)
      markSectionError(requestId, section && { section, category: sectionFailureCategory(error) });
  } catch (error) {
    unstable_rethrow(error);
  }
}
