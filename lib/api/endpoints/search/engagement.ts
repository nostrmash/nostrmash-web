import { searchMiss } from "@/lib/api/endpoints/search/helpers";
import { applyEngagementStats, knownEngagementCounts } from "@/components/explorer/utils";
import {
  getEventCounts,
  getEventCountsBatch,
  getEventsBatch,
  getNoteSummary,
} from "@/lib/api/endpoints/notes";
import { isApiError } from "@/lib/api/errors";
import { isHiddenNoteKind } from "@/lib/api/normalize";
import type { CacheClass } from "@/lib/caching/policies";
import type { EventCountsResponse, EventRecord } from "@/lib/types/api";

function hasEngagementFields(note: EventRecord): boolean {
  return (
    typeof note.reply_count === "number" ||
    typeof note.reaction_count === "number" ||
    typeof note.repost_count === "number" ||
    typeof note.zap_count === "number" ||
    typeof note.zap_msats === "number"
  );
}

/** Attach engagement counters when search/list payloads omit them. */
export async function withSearchEngagementCounts(
  notes: EventRecord[],
  cacheClass: CacheClass
): Promise<EventRecord[]> {
  if (notes.length === 0) return notes;
  if (notes.every(hasEngagementFields)) return notes;

  const ids = [
    ...new Set(
      notes
        .filter((note) => !hasEngagementFields(note))
        .map((note) => note.id.toLowerCase())
        .filter((id) => /^[0-9a-f]{64}$/.test(id))
    ),
  ];
  if (!ids.length) return notes;
  if (ids.length > 1) {
    try {
      const byId = new Map<string, EventCountsResponse>();
      let supported = true;
      for (let start = 0; start < ids.length; start += 50) {
        const batch = await getEventCountsBatch(ids.slice(start, start + 50), cacheClass);
        if (!batch) {
          supported = false;
          break;
        }
        for (const [id, row] of batch) byId.set(id, row);
      }
      if (supported)
        return notes.map((note) => {
          const row = byId.get(note.id.toLowerCase());
          return row && !hasEngagementFields(note)
            ? { ...note, ...knownEngagementCounts(note, row.counts ?? row) }
            : note;
        });
    } catch (error) {
      // Only a missing operation warrants the compatibility request. A busy
      // index should never turn a single failed batch into individual reads.
      if (!isApiError(error) || ![404, 405, 501].includes(error.status)) return notes;
    }
  }

  let batch: Awaited<ReturnType<typeof getEventsBatch>> | undefined;
  if (ids.length > 1) {
    try {
      batch = await getEventsBatch(ids, cacheClass);
    } catch (error) {
      if (!isApiError(error) || ![404, 405, 501].includes(error.status)) return notes;
    }
  }
  const events = new Map(
    batch?.events.filter(hasEngagementFields).map((note) => [note.id.toLowerCase(), note])
  );
  const fallback = new Set(ids.filter((id) => !events.has(id)).slice(0, 4));
  const counts = new Map(
    await Promise.all(
      [...fallback].map(async (id) => {
        const row = await getEventCounts(id, cacheClass).catch(() => undefined);
        return [id, row] as const;
      })
    )
  );
  return notes.map((note) => {
    if (hasEngagementFields(note)) return note;
    const id = note.id.toLowerCase();
    const row = counts.get(id);
    const found = events.get(id) ?? row?.counts ?? row;
    return found ? { ...note, ...knownEngagementCounts(note, found) } : note;
  });
}

/** Direct event-id lookup for search, preferring summary so counts are present. */
export async function lookupNoteWithEngagement(
  eventId: string,
  cacheClass: CacheClass
): Promise<EventRecord | null> {
  const summary = await getNoteSummary(eventId, cacheClass, { explicitLookupStatus: true }).catch(
    searchMiss
  );
  if (!summary) return null;
  const base = summary.note ?? summary.event;
  if (!base || isHiddenNoteKind(base)) return null;
  return applyEngagementStats(base, summary.counts ?? {}, summary.summary ?? {});
}
