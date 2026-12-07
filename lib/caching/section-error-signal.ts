/**
 * Failed-section flag shared by the Next render and the Worker fetch handler.
 *
 * Those run in one isolate but not in one module instance: OpenNext bundles
 * the app separately from `cloudflare/worker.ts`. Module state would not be
 * visible on both sides. `globalThis` is.
 *
 * The id is a request header the Worker sets (`x-nm-cache-id`). Next's
 * `headers()` is read-only, so a server component cannot set a response
 * header; it records the id here while it renders. The Worker reads the flag
 * only after the body has finished, which is after that render.
 */

const REGISTRY_KEY = Symbol.for("nostrmash.sectionLoadErrors");
const TTL_MS = 60_000;
const MAX_ENTRIES = 2000;
const MAX_ID_LENGTH = 80;

export type SectionFailure = {
  section:
    | "note_event"
    | "note_summary"
    | "note_seen_on"
    | "note_counts"
    | "note_thread"
    | "thread_ancestors"
    | "thread_replies"
    | "section_panel"
    | "response_header";
  category:
    | "upstream_partial"
    | "not_found"
    | "rate_limited"
    | "timeout"
    | "upstream_challenged"
    | "upstream_5xx"
    | "upstream_4xx"
    | "unknown";
};

const panelFailure: SectionFailure = { section: "section_panel", category: "unknown" };
type Registry = Map<string, { at: number; failure: SectionFailure }>;

function registry(): Registry {
  const target = globalThis as typeof globalThis & { [REGISTRY_KEY]?: Registry };
  const existing = target[REGISTRY_KEY];
  if (existing) return existing;
  const created: Registry = new Map();
  target[REGISTRY_KEY] = created;
  return created;
}

export const SECTION_ERROR_REQUEST_HEADER = "x-nm-cache-id";

export function markSectionError(requestId: string, failure: SectionFailure = panelFailure): void {
  if (requestId.length === 0 || requestId.length > MAX_ID_LENGTH) return;
  const map = registry();
  const now = Date.now();
  const previous = map.get(requestId);
  if (previous && now - previous.at <= TTL_MS && previous.failure.section !== "section_panel")
    return;
  if (map.size > 200) {
    for (const [id, { at }] of map) {
      if (now - at > TTL_MS) map.delete(id);
    }
  }
  while (map.size >= MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(requestId, { at: now, failure });
}

/** Consume the first specific failure after this request finishes rendering. */
export function takeSectionError(requestId: string): SectionFailure | undefined {
  const map = registry();
  const entry = map.get(requestId);
  map.delete(requestId);
  return entry && Date.now() - entry.at <= TTL_MS ? entry.failure : undefined;
}
