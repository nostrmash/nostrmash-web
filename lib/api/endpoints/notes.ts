import type {
  BatchEventsApiResponse,
  EventAncestorsApiResponse,
  EventAncestorsResponse,
  EventCountsApiResponse,
  EventCountsResponse,
  EventCommentsApiResponse,
  EventCommentsResponse,
  EventDetailResponse,
  EventRecord,
  ReportsApiResponse,
  ReportsResponse,
  EventRepliesApiResponse,
  EventRepliesResponse,
  EventSeenOnApiResponse,
  EventSeenOnResponse,
  NoteSummaryApiResponse,
  RelatedNotesApiResponse,
  RelatedNotesResponse,
  ThreadActivityApiResponse,
  ThreadActivityResponse,
  ThreadApiResponse,
  ThreadSummaryApiResponse,
  ThreadSummaryResponse,
} from "@/lib/types/api";
import { fetchApiJson } from "@/lib/api/http";
import { isHex64Identity } from "@/lib/api/schemas/parse";
import {
  normalizeEventAncestorsResponse,
  normalizeEventCommentsResponse,
  normalizeReportsResponse,
  normalizeEventCountsResponse,
  normalizeEventRecords,
  normalizeEventRepliesResponse,
  normalizeEventSeenOnResponse,
  normalizeNoteSummaryResponse,
  normalizeRelatedNotesResponse,
  normalizeThreadActivityResponse,
  normalizeThreadResponse,
  normalizeThreadSummaryResponse,
} from "@/lib/api/normalize";
import type { CacheClass } from "@/lib/caching/policies";
import { buildCursorQuery, type CursorQuery, nativeApiV1Routes } from "@/lib/api/endpoints/shared";

const EVENTS_BATCH_MAX = 200;

export async function getEvent(
  eventId: string,
  cacheClass: CacheClass = "requestTime",
  options?: { explicitLookupStatus?: boolean; nevent?: string }
) {
  return fetchApiJson<EventDetailResponse>(nativeApiV1Routes.eventById(eventId), {
    cacheClass,
    query:
      options?.explicitLookupStatus || options?.nevent
        ? {
            ...(options.explicitLookupStatus ? { lookup_status: "explicit" } : {}),
            ...(options.nevent ? { nevent: options.nevent } : {}),
          }
        : undefined,
  });
}

export async function getEventsBatch(
  eventIds: string[],
  cacheClass: CacheClass = "requestTime"
): Promise<{ events: EventRecord[]; missing: string[] }> {
  const normalizedIds = Array.from(
    new Set(eventIds.map((id) => id.trim().toLowerCase()).filter((id) => id.length > 0))
  );
  if (normalizedIds.length === 0) {
    return { events: [], missing: [] };
  }

  const events: EventRecord[] = [];
  const missing: string[] = [];

  for (let offset = 0; offset < normalizedIds.length; offset += EVENTS_BATCH_MAX) {
    const chunk = normalizedIds.slice(offset, offset + EVENTS_BATCH_MAX);
    const response = await fetchApiJson<BatchEventsApiResponse>(nativeApiV1Routes.eventsBatch, {
      cacheClass,
      init: {
        method: "POST",
        body: JSON.stringify({ ids: chunk }),
        headers: { "Content-Type": "application/json" },
      },
    });
    events.push(...normalizeEventRecords(response.events));
    if (Array.isArray(response.missing)) {
      for (const id of response.missing) {
        if (typeof id === "string" && id.length > 0) missing.push(id.toLowerCase());
      }
    }
  }

  return { events, missing };
}

/**
 * Search only needs compact counters. Missing rows are explicit and a
 * batch transport error remains distinguishable from an existing empty row.
 */
export async function getEventCountsBatch(eventIds: string[], cacheClass: CacheClass) {
  const result = await fetchApiJson<{
    degraded?: boolean;
    items?: Array<{
      event_id?: string;
      status?: string;
      counts?: Record<string, unknown>;
    }>;
  }>("/api/v1/events/batch/counts", {
    cacheClass,
    init: {
      method: "POST",
      body: JSON.stringify({ ids: eventIds }),
      headers: { "content-type": "application/json" },
    },
  });
  // A degraded envelope is not an authoritative measurement of the requested ids.
  if (result.degraded === true) return null;
  if (!Array.isArray(result.items)) return null;
  const requested = new Set(eventIds.filter((id) => isHex64Identity(id)));
  const accepted = new Map<string, ReturnType<typeof normalizeEventCountsResponse>>();
  const seen = new Set<string>();
  for (const item of result.items) {
    if (!item || typeof item.event_id !== "string" || !isHex64Identity(item.event_id)) continue;
    if (!requested.has(item.event_id)) continue;
    // The contract returns one row per distinct id. A repeated id is not
    // authoritative, including identical copies and later conflicting rows.
    if (seen.has(item.event_id)) {
      accepted.delete(item.event_id);
      continue;
    }
    seen.add(item.event_id);
    if (
      item.status !== "available" ||
      !item.counts ||
      typeof item.counts !== "object" ||
      Array.isArray(item.counts)
    ) {
      continue;
    }
    const normalized = normalizeEventCountsResponse({ counts: item.counts });
    if (!normalized.counts) continue;
    accepted.set(item.event_id, normalized);
  }
  return accepted;
}

export async function getEventComments(
  eventId: string,
  cacheClass: CacheClass = "shortTtl"
): Promise<EventCommentsResponse> {
  const response = await fetchApiJson<EventCommentsApiResponse>(
    nativeApiV1Routes.eventCommentsById(eventId),
    { cacheClass }
  );
  return normalizeEventCommentsResponse(response);
}

export async function getEventReports(
  eventId: string,
  cacheClass: CacheClass = "shortTtl"
): Promise<ReportsResponse> {
  const response = await fetchApiJson<ReportsApiResponse>(
    nativeApiV1Routes.eventReportsById(eventId),
    { cacheClass }
  );
  return normalizeReportsResponse(response);
}

export async function getEventSeenOn(
  eventId: string,
  cacheClass: CacheClass = "requestTime"
): Promise<EventSeenOnResponse> {
  const response = await fetchApiJson<EventSeenOnApiResponse>(
    nativeApiV1Routes.eventSeenOnById(eventId),
    {
      cacheClass,
    }
  );
  return normalizeEventSeenOnResponse(response);
}

export async function getEventCounts(
  eventId: string,
  cacheClass: CacheClass = "requestTime"
): Promise<EventCountsResponse> {
  const response = await fetchApiJson<EventCountsApiResponse>(
    nativeApiV1Routes.eventCountsById(eventId),
    {
      cacheClass,
    }
  );
  return normalizeEventCountsResponse(response);
}

export async function getThread(eventId: string, cacheClass: CacheClass = "requestTime") {
  const response = await fetchApiJson<ThreadApiResponse>(
    nativeApiV1Routes.threadByEventId(eventId),
    {
      cacheClass,
      query: { lookup_status: "explicit" },
    }
  );
  return normalizeThreadResponse(response);
}
export async function getEventAncestors(
  eventId: string,
  cacheClass: CacheClass = "requestTime",
  query?: CursorQuery
): Promise<EventAncestorsResponse> {
  const response = await fetchApiJson<EventAncestorsApiResponse>(
    nativeApiV1Routes.eventAncestorsById(eventId),
    {
      cacheClass,
      query: buildCursorQuery(query),
    }
  );
  return normalizeEventAncestorsResponse(response);
}

export async function getEventReplies(
  eventId: string,
  cacheClass: CacheClass = "requestTime",
  query?: CursorQuery
): Promise<EventRepliesResponse> {
  const response = await fetchApiJson<EventRepliesApiResponse>(
    nativeApiV1Routes.eventRepliesById(eventId),
    {
      cacheClass,
      query: buildCursorQuery(query),
    }
  );
  return normalizeEventRepliesResponse(response);
}

export async function getThreadSummary(
  rootEventId: string,
  cacheClass: CacheClass = "requestTime"
): Promise<ThreadSummaryResponse> {
  const response = await fetchApiJson<ThreadSummaryApiResponse>(
    nativeApiV1Routes.threadSummaryByRootEventId(rootEventId),
    {
      cacheClass,
    }
  );
  return normalizeThreadSummaryResponse(response);
}

export async function getThreadActivity(
  rootEventId: string,
  cacheClass: CacheClass = "requestTime",
  query?: CursorQuery
): Promise<ThreadActivityResponse> {
  const response = await fetchApiJson<ThreadActivityApiResponse>(
    nativeApiV1Routes.threadActivityByRootEventId(rootEventId),
    {
      cacheClass,
      query: buildCursorQuery(query),
    }
  );
  return normalizeThreadActivityResponse(response);
}

export async function getRelatedNotes(
  eventId: string,
  cacheClass: CacheClass = "requestTime",
  query?: CursorQuery
): Promise<RelatedNotesResponse> {
  const response = await fetchApiJson<RelatedNotesApiResponse>(
    nativeApiV1Routes.noteRelatedByEventId(eventId),
    {
      cacheClass,
      query: buildCursorQuery(query),
    }
  );
  return normalizeRelatedNotesResponse(response);
}

export async function getNoteSummary(
  eventId: string,
  cacheClass: CacheClass = "shortTtl",
  options?: {
    includeActivity?: boolean;
    includeReportCount?: boolean;
    explicitLookupStatus?: boolean;
    nevent?: string;
  }
) {
  const response = await fetchApiJson<NoteSummaryApiResponse>(
    nativeApiV1Routes.noteSummaryByEventId(eventId),
    {
      cacheClass,
      query: {
        ...(options?.includeActivity === false ? { include_activity: "false" } : {}),
        ...(options?.includeReportCount ? { include_report_count: "true" } : {}),
        ...(options?.explicitLookupStatus ? { lookup_status: "explicit" } : {}),
        ...(options?.nevent ? { nevent: options.nevent } : {}),
      },
    }
  );
  return normalizeNoteSummaryResponse(response);
}
