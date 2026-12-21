import { readSummaryReportStatus } from "@/lib/notes/reports";
import type {
  EventAncestorsResponse,
  EventCountsResponse,
  EventRepliesResponse,
  EventSeenOnResponse,
  NoteSummaryResponse,
  RelatedNotesResponse,
  ThreadActivityResponse,
  ThreadResponse,
  ThreadSummaryResponse,
} from "@/lib/types/api";
import {
  asArray,
  asBoolean,
  asNonNegativeInteger,
  asRecord,
  asString,
  compactDefined,
} from "@/lib/api/normalize/helpers";
import {
  normalizeEventRecord,
  normalizeEventRecords,
  normalizeProfile,
  normalizeProfileStats,
} from "@/lib/api/normalize/entities";
import { normalizeReactionBreakdown } from "@/lib/api/normalize/ecosystem";
import { readTrustedEngagementShare } from "@/lib/api/normalize/surfaces";
import { normalizeRelayObservation } from "@/lib/api/normalize/relays";

export function normalizeThreadResponse(value: unknown): ThreadResponse {
  const record = asRecord(value) ?? {};
  const event = normalizeEventRecord(record.event);

  return {
    ...record,
    event: event ?? undefined,
    root: event ?? undefined,
    // Native empty slices can be null. Preserve omitted sections so callers
    // can recover them from their individual endpoints on older APIs.
    ancestors:
      Array.isArray(record.ancestors) || record.ancestors === null
        ? normalizeEventRecords(record.ancestors)
        : undefined,
    replies:
      Array.isArray(record.replies) || record.replies === null
        ? normalizeEventRecords(record.replies)
        : undefined,
  };
}

export function normalizeEventAncestorsResponse(value: unknown): EventAncestorsResponse {
  const record = asRecord(value) ?? {};
  const context = asRecord(record.context);
  const missingAncestorIds = asArray(
    record.missing_ancestor_ids ?? context?.missing_ancestor_ids ?? record.missing
  ).filter((entry): entry is string => typeof entry === "string" && entry.length > 0);

  return {
    ...record,
    event: normalizeEventRecord(record.event ?? record.note) ?? undefined,
    ancestors: normalizeEventRecords(record.ancestors ?? context?.ancestors ?? record.events),
    missing_ancestor_ids: missingAncestorIds.length > 0 ? missingAncestorIds : undefined,
  };
}

export function normalizeEventRepliesResponse(value: unknown): EventRepliesResponse {
  const record = asRecord(value) ?? {};
  const thread = asRecord(record.thread);
  const rootEventId = asString(record.root_event_id) ?? asString(thread?.root_event_id);

  return {
    ...record,
    event: normalizeEventRecord(record.event ?? record.note) ?? undefined,
    root_event_id: rootEventId,
    replies: normalizeEventRecords(
      record.replies ?? record.notes ?? record.events ?? record.children ?? thread?.replies
    ),
  };
}

export function normalizeThreadSummaryResponse(value: unknown): ThreadSummaryResponse {
  const record = asRecord(value) ?? {};
  const summaryRecord = asRecord(record.summary) ?? asRecord(record.thread_summary);
  const countsRecord = asRecord(record.counts) ?? asRecord(summaryRecord?.counts);
  const rootEventId = asString(record.root_event_id) ?? asString(summaryRecord?.root_event_id);

  return {
    ...record,
    root_event_id: rootEventId,
    summary: summaryRecord ?? undefined,
    counts: countsRecord ? sanitizeCountRecord(countsRecord) : undefined,
  };
}

export function normalizeThreadActivityResponse(value: unknown): ThreadActivityResponse {
  const record = asRecord(value) ?? {};
  const timeline = asRecord(record.timeline);
  const rootEventId =
    asString(record.root_event_id) ??
    asString(asRecord(record.thread)?.root_event_id) ??
    asString(timeline?.root_event_id);

  // The activity route returns hotspot counts (`activity: { replies_24h }`),
  // not a list of events. Only an array is a timeline.
  const activityRecord = asRecord(record.activity);
  const activityEvents = Array.isArray(record.activity)
    ? record.activity
    : (record.events ?? record.notes ?? timeline?.events);

  return {
    ...record,
    root_event_id: rootEventId,
    activity: normalizeEventRecords(activityEvents),
    replies_24h:
      asNonNegativeInteger(activityRecord?.replies_24h) ?? asNonNegativeInteger(record.replies_24h),
    replies_7d:
      asNonNegativeInteger(activityRecord?.replies_7d) ?? asNonNegativeInteger(record.replies_7d),
    participant_count: asNonNegativeInteger(record.participant_count),
  };
}

export function normalizeRelatedNotesResponse(value: unknown): RelatedNotesResponse {
  const record = asRecord(value) ?? {};
  const note = asRecord(record.note);
  const eventId = asString(record.event_id) ?? asString(note?.id) ?? asString(record.id);

  return {
    ...record,
    event_id: eventId,
    related: normalizeEventRecords(
      record.related ?? record.related_notes ?? record.notes ?? record.events
    ),
  };
}

export function normalizeNoteSummaryResponse(value: unknown): NoteSummaryResponse {
  const record = asRecord(value) ?? {};
  const event = normalizeEventRecord(record.event);
  const author = asRecord(record.author);
  const authorProfile = normalizeProfile(author);
  const authorStats = normalizeProfileStats(author?.stats);
  const counts = asRecord(record.counts);
  const media = asRecord(record.media);
  const thread = asRecord(record.thread);
  const conversationActivity = asRecord(record.conversation_activity);
  const sanitizedCounts = counts ? sanitizeCountRecord(counts) : undefined;
  const summary = compactDefined({
    reply_count: asNonNegativeInteger(sanitizedCounts?.reply_count),
    reaction_count: asNonNegativeInteger(sanitizedCounts?.reaction_count),
    repost_count: asNonNegativeInteger(sanitizedCounts?.repost_count),
    zap_count: asNonNegativeInteger(sanitizedCounts?.zap_count),
    zap_msats: asNonNegativeInteger(sanitizedCounts?.zap_msats),
    has_image: asBoolean(media?.has_image),
    has_video: asBoolean(media?.has_video),
    has_link: asBoolean(media?.has_link),
    has_article: asBoolean(media?.has_article),
    attachment_count: asNonNegativeInteger(media?.attachment_count),
    replies_24h: asNonNegativeInteger(conversationActivity?.replies_24h),
    replies_7d: asNonNegativeInteger(conversationActivity?.replies_7d),
    root_event_id: asString(thread?.root_event_id),
    parent_event_id: asString(thread?.parent_event_id),
  });

  return {
    ...record,
    report_status: readSummaryReportStatus(record.report_status),
    event: event ?? undefined,
    note: event ?? undefined,
    author: author
      ? {
          ...author,
          pubkey: asString(author.pubkey) ?? authorProfile?.pubkey,
          profile: authorProfile ?? undefined,
          stats: authorStats,
        }
      : undefined,
    counts: sanitizedCounts,
    media: media ?? undefined,
    thread: thread ?? undefined,
    summary,
  };
}

export function normalizeEventSeenOnResponse(value: unknown): EventSeenOnResponse {
  const record = asRecord(value) ?? {};
  const candidateRelays =
    record.relays ?? record.seen_on ?? record.seenOn ?? record.observations ?? record.entries;
  const relays = asArray(candidateRelays)
    .map((entry) => normalizeRelayObservation(entry))
    .filter(
      (entry): entry is { relay_url?: string; seen_at?: string | number; [key: string]: unknown } =>
        entry !== null
    );

  return {
    ...record,
    relays: relays.length > 0 ? relays : undefined,
  };
}

export function normalizeEventCountsResponse(value: unknown): EventCountsResponse {
  const record = asRecord(value) ?? {};
  const countsRecord = asRecord(record.counts);
  const reactionBreakdown = normalizeReactionBreakdown(
    record.reaction_breakdown ?? countsRecord?.reaction_breakdown
  );
  const withBreakdown = (counts: Record<string, unknown> | undefined): EventCountsResponse => {
    const next: EventCountsResponse = {
      ...record,
      counts,
    };
    if (reactionBreakdown.length > 0) next.reaction_breakdown = reactionBreakdown;
    else delete next.reaction_breakdown;
    const trusted = readTrustedEngagementShare(record);
    if (trusted === undefined) delete next.trusted_engagement_share;
    else next.trusted_engagement_share = trusted;
    return next;
  };

  if (countsRecord) {
    return withBreakdown(sanitizeCountRecord(countsRecord));
  }

  const counts = compactDefined({
    reply_count: asNonNegativeInteger(record.reply_count) ?? asNonNegativeInteger(record.replies),
    reaction_count:
      asNonNegativeInteger(record.reaction_count) ?? asNonNegativeInteger(record.reactions),
    repost_count: asNonNegativeInteger(record.repost_count) ?? asNonNegativeInteger(record.reposts),
    zap_count: asNonNegativeInteger(record.zap_count) ?? asNonNegativeInteger(record.zaps),
    zap_msats: asNonNegativeInteger(record.zap_msats),
    quote_count: asNonNegativeInteger(record.quote_count) ?? asNonNegativeInteger(record.quotes),
  });

  return withBreakdown(Object.keys(counts).length > 0 ? counts : undefined);
}

const COUNT_FIELDS = [
  "reply_count",
  "reaction_count",
  "repost_count",
  "zap_count",
  "zap_msats",
  "quote_count",
  "bookmark_count",
] as const;

function sanitizeCountRecord(record: Record<string, unknown>): Record<string, number> | undefined {
  const counts: Record<string, number> = {};
  for (const key of COUNT_FIELDS) {
    const value = asNonNegativeInteger(record[key]);
    if (value !== undefined) counts[key] = value;
  }
  return Object.keys(counts).length > 0 ? counts : undefined;
}
