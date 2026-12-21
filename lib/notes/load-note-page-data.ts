import { readTrustedEngagementShare } from "@/lib/api/normalize/surfaces";
import { cache } from "react";

import type { NoteContentResolution } from "@/components/explorer/note-content";
import { applyEngagementStats } from "@/components/explorer/utils";
import { isApiError } from "@/lib/api/errors";
import { normalizeEventRecord } from "@/lib/api/normalize/entities";
import { isRecord } from "@/lib/api/normalize/helpers";
import {
  getEventAncestors,
  getEvent,
  getEventComments,
  getEventCounts,
  getEventReplies,
  getEventSeenOn,
  getNoteSummary,
  getRelatedNotes,
  getThreadActivity,
  getThreadSummary,
  getThread,
} from "@/lib/api/endpoints";
import { extractNativeApiSemantics } from "@/lib/api/normalize";
import {
  fetchEventsById,
  fetchProfilesByPubkey,
  hasProfilePicture,
  listHydratablePubkeys,
  mergeHydratedProfile,
} from "@/lib/api/profile-hydration";
import { summarizeLoadErrors, toUserFacingErrorMessage } from "@/lib/errors/user-message";
import { notePublicSectionError } from "@/lib/caching/note-section-error";
import { readReactionBreakdown } from "@/lib/notes/reaction-breakdown";
import { isReusableEvent, resolveContentReferences } from "@/lib/notes/resolve-content-refs";
import type { ThreadActivityStats } from "@/lib/notes/thread-activity";
import { isRepostEvent } from "@/lib/notes/repost";
import { resolveReplyParent, resolveReplyRoot } from "@/lib/notes/thread-tree";
import { readSearchParam, toUrlSearchParams } from "@/lib/search-params/pagination";
import type { EventRecord, Profile } from "@/lib/types/api";

export const getNoteSummaryCached = cache(async (eventId: string, nevent?: string) => {
  const summary = await getNoteSummary(eventId, nevent ? "requestTime" : "shortTtl", {
    includeActivity: false,
    includeReportCount: true,
    ...(nevent ? { nevent } : {}),
    explicitLookupStatus: true,
  });
  if (summary?.partial === true) await notePublicSectionError("note_summary", "upstream_partial");
  return summary;
});

function rateLimitNotice(error: unknown): string | undefined {
  if (!isApiError(error) || !error.isRateLimited) return undefined;
  const delay = error.retryAfter;
  if (delay && /^\d+$/.test(delay) && Number(delay) > 0) {
    const seconds = Number(delay);
    return `The index is busy. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
  }
  return "The index is busy. Try again shortly.";
}

function hasCanonicalPayloadFields(note: EventRecord | undefined, eventId: string): boolean {
  if (!note) return false;
  if (typeof note.id !== "string" || note.id.length === 0) return false;
  if (note.id !== eventId) return false;
  if (typeof note.pubkey !== "string" || note.pubkey.length === 0) return false;
  if (typeof note.content !== "string") return false;
  if (typeof note.created_at !== "number" || !Number.isFinite(note.created_at)) return false;
  return typeof note.kind === "number" && Number.isFinite(note.kind);
}

function resolveReferencesWithAuthors(
  notes: EventRecord[],
  authorsByPubkey: NoteContentResolution["profilesByPubkey"],
  knownEvents?: NoteContentResolution["eventsById"]
): Promise<NoteContentResolution> {
  return resolveContentReferences(notes, {
    known: { profilesByPubkey: authorsByPubkey, eventsById: knownEvents },
  }).catch(() => ({ profilesByPubkey: authorsByPubkey, eventsById: knownEvents ?? {} }));
}

function readContextFlags(resolvedSearchParams: Record<string, string | string[] | undefined>) {
  const repliesCursor = readSearchParam(resolvedSearchParams, "replies_cursor");
  const activityCursor = readSearchParam(resolvedSearchParams, "activity_cursor");
  const relatedCursor = readSearchParam(resolvedSearchParams, "related_cursor");
  const viewMode = readSearchParam(resolvedSearchParams, "view");
  const includeExtendedContext = viewMode === "full";
  return {
    repliesCursor,
    activityCursor,
    relatedCursor,
    includeExtendedContext,
    includeThreadActivity: includeExtendedContext || typeof activityCursor === "string",
    includeRelatedNotes: includeExtendedContext || typeof relatedCursor === "string",
    currentSearchParams: toUrlSearchParams(resolvedSearchParams),
  };
}

/** Fast path: summary + optional enrichment + focal author/content refs only. */
export async function loadNoteFocalData(eventId: string, nevent?: string) {
  const errors: string[] = [];
  let summaryFailure: unknown;
  let noteSummary: Awaited<ReturnType<typeof getNoteSummary>> | null = null;
  let eventPayload: Awaited<ReturnType<typeof getEvent>> | null = null;
  let eventSeenOnPayload: Awaited<ReturnType<typeof getEventSeenOn>> | null = null;
  let eventCountsPayload: Awaited<ReturnType<typeof getEventCounts>> | null = null;

  try {
    noteSummary = await getNoteSummaryCached(eventId, nevent);
  } catch (error) {
    summaryFailure = error;
    errors.push(toUserFacingErrorMessage(error, "Failed to load note summary."));
  }

  const summaryUnavailable = isApiError(summaryFailure) && summaryFailure.isLookupUnavailable;
  let backoff = summaryUnavailable
    ? toUserFacingErrorMessage(summaryFailure, "")
    : rateLimitNotice(summaryFailure);
  const focalFromPrimary = noteSummary?.note;
  const shouldFetchCanonicalEvent =
    !summaryUnavailable && !hasCanonicalPayloadFields(focalFromPrimary, eventId);
  const counts = noteSummary?.counts;
  const confirmedNoReactions =
    counts?.reaction_count === 0 &&
    Array.isArray(counts.reaction_breakdown) &&
    counts.reaction_breakdown.length === 0 &&
    (counts.trusted_engagement_share === null || readTrustedEngagementShare(counts) !== undefined);
  const shouldFetchCounts =
    !backoff &&
    !confirmedNoReactions &&
    (!counts ||
      Object.keys(counts).length === 0 ||
      readReactionBreakdown(noteSummary).length === 0);
  const summaryProvenance = isRecord(noteSummary?.provenance) ? noteSummary.provenance : undefined;
  const summaryRelayHints =
    (isRecord(noteSummary) && Array.isArray((noteSummary as Record<string, unknown>).seen_on)) ||
    (isRecord(summaryProvenance) && Array.isArray(summaryProvenance.relays));
  const shouldFetchSeenOn = !backoff && !summaryRelayHints;

  const [eventResult, seenOnResult, countsResult] = await Promise.allSettled([
    shouldFetchCanonicalEvent
      ? getEvent(eventId, nevent ? "requestTime" : "shortTtl", {
          explicitLookupStatus: true,
          ...(nevent ? { nevent } : {}),
        })
      : Promise.resolve(null),
    shouldFetchSeenOn ? getEventSeenOn(eventId, "shortTtl") : Promise.resolve(null),
    !summaryUnavailable && shouldFetchCounts
      ? getEventCounts(eventId, "shortTtl")
      : Promise.resolve(null),
  ]);

  if (eventResult.status === "fulfilled") eventPayload = eventResult.value;
  else if (shouldFetchCanonicalEvent) {
    errors.push(toUserFacingErrorMessage(eventResult.reason, ""));
  }
  if (seenOnResult.status === "fulfilled") eventSeenOnPayload = seenOnResult.value;
  else if (shouldFetchSeenOn) {
    errors.push(toUserFacingErrorMessage(seenOnResult.reason, ""));
  }
  if (countsResult.status === "fulfilled") eventCountsPayload = countsResult.value;
  else if (shouldFetchCounts) {
    errors.push(toUserFacingErrorMessage(countsResult.reason, ""));
  }

  if (backoff) {
    await notePublicSectionError("note_summary", summaryFailure);
  } else {
    for (const [section, result] of [
      ["note_event", eventResult],
      ["note_seen_on", seenOnResult],
      ["note_counts", countsResult],
    ] as const) {
      if (result.status !== "rejected") continue;
      backoff =
        isApiError(result.reason) && result.reason.isLookupUnavailable
          ? toUserFacingErrorMessage(result.reason, "")
          : rateLimitNotice(result.reason);
      if (backoff) {
        await notePublicSectionError(section, result.reason);
        break;
      }
    }
  }

  const authorProfileFromSummary =
    isRecord(noteSummary?.author) && isRecord(noteSummary.author.profile)
      ? (noteSummary.author.profile as Profile)
      : undefined;

  const focal = shouldFetchCanonicalEvent
    ? (eventPayload?.event ?? noteSummary?.note)
    : noteSummary?.note;
  const summaryAuthorKey = authorProfileFromSummary?.pubkey?.toLowerCase();
  const focalKey = focal?.pubkey?.toLowerCase();
  const authorsByPubkey: Record<string, Profile> = {};
  if (summaryAuthorKey && authorProfileFromSummary) {
    authorsByPubkey[summaryAuthorKey] = authorProfileFromSummary;
  }
  if (
    !backoff &&
    focalKey &&
    (focalKey !== summaryAuthorKey ||
      !(authorProfileFromSummary?.name?.trim() || authorProfileFromSummary?.display_name?.trim()) ||
      !hasProfilePicture(authorProfileFromSummary))
  ) {
    const hydrated = await fetchProfilesByPubkey([focalKey], "shortTtl").catch(
      () => ({}) as Record<string, Profile>
    );
    const author = hydrated[focalKey];
    if (author) {
      authorsByPubkey[focalKey] =
        focalKey === summaryAuthorKey && authorProfileFromSummary
          ? mergeHydratedProfile(authorProfileFromSummary, author)
          : author;
    }
  }

  const linked = isRecord(noteSummary?.quote_repost_context)
    ? noteSummary.quote_repost_context
    : undefined;
  const reference = normalizeEventRecord(linked?.reference_event);
  const knownEvents =
    reference && isReusableEvent(reference)
      ? { [reference.id.toLowerCase()]: reference }
      : undefined;
  const contentResolution =
    !backoff && focal
      ? await resolveReferencesWithAuthors([focal], authorsByPubkey, knownEvents)
      : { profilesByPubkey: authorsByPubkey, eventsById: {} };

  // Prefer the index's thread context; fall back to the event's own NIP-10
  // tags so replies are still recognised when the summary omits it.
  const threadContextFromSummary = isRecord(noteSummary?.thread) ? noteSummary.thread : {};
  // Kind 6 and 16 `e` tags point at the reposted event, not a reply parent.
  const repost = focal ? isRepostEvent(focal) : false;
  const rootEventId = repost
    ? undefined
    : typeof threadContextFromSummary.root_event_id === "string"
      ? threadContextFromSummary.root_event_id
      : focal
        ? resolveReplyRoot(focal)
        : undefined;
  const parentEventId = repost
    ? undefined
    : typeof threadContextFromSummary.parent_event_id === "string"
      ? threadContextFromSummary.parent_event_id
      : focal
        ? resolveReplyParent(focal)
        : undefined;

  const compactErrors = errors.filter((value) => value.length > 0);
  const errorMessage =
    !noteSummary && !eventPayload && compactErrors.length > 0
      ? (summarizeLoadErrors(compactErrors) ?? "")
      : "";

  if (!backoff && errorMessage && !focal) {
    if (eventResult.status === "rejected")
      await notePublicSectionError("note_event", eventResult.reason);
    else await notePublicSectionError("note_summary", summaryFailure);
  }

  const semantics = extractNativeApiSemantics(
    noteSummary,
    eventSeenOnPayload,
    eventCountsPayload,
    eventPayload
  );
  const resolvedAuthor =
    (typeof focal?.pubkey === "string" ? authorsByPubkey[focal.pubkey.toLowerCase()] : undefined) ??
    authorProfileFromSummary;

  return {
    authorsByPubkey,
    contentResolution,
    errorMessage: backoff ?? errorMessage,
    deferRelatedReads: Boolean(backoff),
    eventCountsPayload,
    eventPayload,
    eventSeenOnPayload,
    focal,
    noteSummary,
    parentEventId,
    resolvedAuthor,
    rootEventId,
    semantics,
    summaryProvenance,
  };
}

function deferredThread(errorMessage: string) {
  return {
    ancestors: [] as EventRecord[],
    ancestorsPayload: null,
    authorsByPubkey: {} as Record<string, Profile>,
    contentResolution: EMPTY_RESOLUTION,
    errorMessage,
    missingAncestorIds: [] as string[],
    rateLimited: true,
    replies: [] as EventRecord[],
    repliesNextCursor: undefined,
    repliesReadFailed: true,
    repliesPayload: null,
    rootEventId: undefined,
    threadPayload: null,
  };
}

export async function loadNoteThreadData(
  eventId: string,
  resolvedSearchParams: Record<string, string | string[] | undefined>,
  reportedReplyCount?: number,
  known?: NoteContentResolution
) {
  const { repliesCursor } = readContextFlags(resolvedSearchParams);
  const errors: string[] = [];
  let threadPayload: Awaited<ReturnType<typeof getThread>> | null = null;
  let ancestorsPayload: Awaited<ReturnType<typeof getEventAncestors>> | null = null;
  let repliesPayload: Awaited<ReturnType<typeof getEventReplies>> | null = null;

  try {
    threadPayload = await getThread(eventId, "shortTtl");
  } catch (error) {
    const notice = rateLimitNotice(error);
    if (notice) {
      await notePublicSectionError("note_thread", error);
      return deferredThread(notice);
    }
    errors.push(toUserFacingErrorMessage(error, "Failed to load note thread."));
  }
  const needsAncestors = !threadPayload?.ancestors || !("missing_ancestor_ids" in threadPayload);
  const needsReplies =
    Boolean(repliesCursor) ||
    !threadPayload?.replies ||
    !("next_cursor" in threadPayload) ||
    (threadPayload.replies.length === 0 && (reportedReplyCount ?? 0) > 0);
  const [ancestorsResult, repliesResult] = await Promise.allSettled([
    needsAncestors ? getEventAncestors(eventId, "shortTtl") : null,
    needsReplies ? getEventReplies(eventId, "shortTtl", { cursor: repliesCursor }) : null,
  ]);
  if (ancestorsResult.status === "fulfilled") ancestorsPayload = ancestorsResult.value;
  else errors.push(toUserFacingErrorMessage(ancestorsResult.reason, "Failed to load ancestors."));
  if (repliesResult.status === "fulfilled") repliesPayload = repliesResult.value;
  else errors.push(toUserFacingErrorMessage(repliesResult.reason, "Failed to load replies."));

  const repliesReadFailed = repliesResult.status === "rejected";
  if (repliesResult.status === "rejected")
    await notePublicSectionError("thread_replies", repliesResult.reason);
  else if (ancestorsResult.status === "rejected")
    await notePublicSectionError("thread_ancestors", ancestorsResult.reason);

  const ancestors = ancestorsPayload?.ancestors ?? threadPayload?.ancestors ?? [];
  // The thread normalizer excludes kind-1111 comments. The separate comment
  // loader supplies their counters and merges them into the conversation once.
  const replies = repliesPayload?.replies ?? (repliesCursor ? [] : (threadPayload?.replies ?? []));
  const missingAncestorIds =
    ancestorsPayload?.missing_ancestor_ids ?? threadPayload?.missing_ancestor_ids ?? [];
  const repliesNextCursor = repliesPayload
    ? repliesPayload.next_cursor
    : repliesCursor
      ? undefined
      : threadPayload?.next_cursor;
  const rootEventId =
    repliesPayload?.root_event_id ??
    threadPayload?.root?.id ??
    ancestorsPayload?.ancestors?.[0]?.id;

  const threadEvents = [...ancestors, ...replies, threadPayload?.root].filter(
    (note): note is EventRecord => Boolean(note)
  );
  const authorKeys = listHydratablePubkeys(threadEvents.map((note) => note.pubkey));
  const knownAuthors = Object.fromEntries(
    authorKeys.flatMap((key) => {
      const profile = known?.profilesByPubkey?.[key];
      return profile ? [[key, profile] as const] : [];
    })
  );
  const missingAuthors = authorKeys.filter((key) => !knownAuthors[key]);
  const hydrated = await fetchProfilesByPubkey(missingAuthors, "shortTtl").catch(
    () => ({}) as Record<string, Profile>
  );
  const authorsByPubkey = { ...knownAuthors, ...hydrated };
  const contentResolution = await resolveReferencesWithAuthors(
    threadEvents,
    { ...known?.profilesByPubkey, ...authorsByPubkey },
    known?.eventsById
  );

  return {
    ancestors,
    ancestorsPayload,
    authorsByPubkey,
    contentResolution,
    errorMessage: errors.filter(Boolean).join(" | "),
    missingAncestorIds,
    replies,
    repliesNextCursor,
    rateLimited: false,
    repliesReadFailed,
    repliesPayload,
    rootEventId,
    threadPayload,
  };
}

const EMPTY_RESOLUTION: NoteContentResolution = { profilesByPubkey: {}, eventsById: {} };

export function mergeNoteContentResolution(
  base?: NoteContentResolution,
  extra?: NoteContentResolution
): NoteContentResolution {
  return {
    profilesByPubkey: { ...base?.profilesByPubkey, ...extra?.profilesByPubkey },
    eventsById: { ...base?.eventsById, ...extra?.eventsById },
  };
}

async function attachCommentCounts(comments: EventRecord[]): Promise<EventRecord[]> {
  const missing = comments.filter(
    (comment) =>
      typeof comment.id === "string" &&
      comment.id.length > 0 &&
      typeof comment.reply_count !== "number"
  );
  if (missing.length === 0) return [...comments];
  const ids = [...new Set(missing.map((comment) => comment.id.toLowerCase()))];
  // Current comment responses already include counts. Older responses can use
  // the batch events endpoint, retaining the detailed reaction fallback.
  const batched = ids.length > 1 ? await fetchEventsById(ids, "shortTtl") : {};
  const byId = new Map<string, EventRecord | Awaited<ReturnType<typeof getEventCounts>>>();
  await Promise.all(
    ids.map(async (id) => {
      const event = batched[id];
      if (event && typeof event.reply_count === "number") {
        byId.set(id, event);
        if (event.reaction_count === 0 || readReactionBreakdown(event).length > 0) return;
      }
      try {
        byId.set(id, await getEventCounts(id, "shortTtl"));
      } catch {
        // Keep any counts already supplied by the batch.
      }
    })
  );
  if (byId.size === 0) return [...comments];
  return comments.map((comment) => {
    const id = typeof comment.id === "string" ? comment.id.toLowerCase() : "";
    const counts = byId.get(id);
    if (!counts) return comment;
    const reactionBreakdown = readReactionBreakdown(counts);
    return {
      ...applyEngagementStats(comment, counts),
      ...(reactionBreakdown.length > 0 ? { reaction_breakdown: reactionBreakdown } : {}),
    };
  });
}

/**
 * Kind 1111 comments on this event, with the same engagement counters a reply
 * carries. Missing counts are filled from the counts route until the comments
 * payload includes them. Failures leave the conversation on replies alone.
 */
export async function loadNoteComments(
  eventId: string,
  knownReferences?: NoteContentResolution
): Promise<{
  comments: EventRecord[];
  authorsByPubkey: Record<string, Profile>;
  contentResolution: NoteContentResolution;
}> {
  const empty = {
    comments: [] as EventRecord[],
    authorsByPubkey: {} as Record<string, Profile>,
    contentResolution: EMPTY_RESOLUTION,
  };
  const focal = eventId.toLowerCase();
  let comments: EventRecord[] = [];
  try {
    const payload = await getEventComments(eventId, "shortTtl");
    comments = (payload.comments ?? []).filter((comment) => {
      const id = typeof comment.id === "string" ? comment.id.toLowerCase() : "";
      return id.length > 0 && id !== focal;
    });
  } catch {
    return empty;
  }
  if (comments.length === 0) return empty;

  const keys = listHydratablePubkeys(comments.map((comment) => comment.pubkey));
  const knownAuthors = Object.fromEntries(
    keys.flatMap((key) => {
      const profile = knownReferences?.profilesByPubkey?.[key];
      return profile ? [[key, profile] as const] : [];
    })
  );
  const [authorsByPubkey, withCounts] = await Promise.all([
    fetchProfilesByPubkey(
      keys.filter((key) => !knownAuthors[key]),
      "shortTtl"
    )
      .then((profiles) => ({ ...knownAuthors, ...profiles }))
      .catch(() => knownAuthors),
    attachCommentCounts(comments),
  ]);
  const contentResolution = await resolveReferencesWithAuthors(
    comments,
    { ...knownReferences?.profilesByPubkey, ...authorsByPubkey },
    knownReferences?.eventsById
  );

  const known = new Set(
    [...Object.keys(authorsByPubkey), ...Object.keys(contentResolution.profilesByPubkey ?? {})].map(
      (key) => key.toLowerCase()
    )
  );
  const quotedAuthorPubkeys = Object.values(contentResolution.eventsById ?? {})
    .map((event) => (typeof event?.pubkey === "string" ? event.pubkey : ""))
    .filter((pubkey) => pubkey.length > 0 && !known.has(pubkey.toLowerCase()));
  const quotedAuthors =
    quotedAuthorPubkeys.length > 0
      ? await fetchProfilesByPubkey(quotedAuthorPubkeys, "shortTtl").catch(
          () => ({}) as Record<string, Profile>
        )
      : {};

  return {
    comments: withCounts,
    authorsByPubkey,
    contentResolution: {
      profilesByPubkey: {
        ...contentResolution.profilesByPubkey,
        ...authorsByPubkey,
        ...quotedAuthors,
      },
      eventsById: contentResolution.eventsById,
    },
  };
}

/** One cursor page of replies. Omit `cursor` for the first page. */
export async function loadRepliesPage(eventId: string, cursor?: string) {
  const payload = await getEventReplies(eventId, "shortTtl", cursor ? { cursor } : undefined);
  const replies = payload.replies ?? [];

  let authorsByPubkey: Record<string, Profile> = {};
  try {
    authorsByPubkey = await fetchProfilesByPubkey(
      listHydratablePubkeys(replies.flatMap((note) => (note.pubkey ? [note.pubkey] : []))),
      "shortTtl"
    );
  } catch {
    authorsByPubkey = {};
  }

  const contentResolution = await resolveReferencesWithAuthors(replies, authorsByPubkey);

  return {
    authorsByPubkey,
    contentResolution,
    replies,
    repliesNextCursor: payload.next_cursor,
  };
}

/** Hotspot counts for the replies heading. The activity route does not return events. */
export const loadThreadActivityStats = cache(
  async (rootEventId: string): Promise<ThreadActivityStats> => {
    try {
      const payload = await getThreadActivity(rootEventId, "shortTtl");
      return {
        replies24h: typeof payload.replies_24h === "number" ? payload.replies_24h : undefined,
        replies7d: typeof payload.replies_7d === "number" ? payload.replies_7d : undefined,
        participantCount:
          typeof payload.participant_count === "number" ? payload.participant_count : undefined,
      };
    } catch {
      return {};
    }
  }
);

export async function loadNoteActivityData(
  rootEventId: string,
  resolvedSearchParams: Record<string, string | string[] | undefined>
) {
  const { activityCursor, includeThreadActivity } = readContextFlags(resolvedSearchParams);
  if (!includeThreadActivity) {
    return {
      activity: [] as EventRecord[],
      activityNextCursor: undefined as string | undefined,
      includeThreadActivity: false,
      threadActivityPayload: null,
      threadSummaryPayload: null,
      authorsByPubkey: {} as Record<string, Profile>,
      contentResolution: { profilesByPubkey: {}, eventsById: {} } as Awaited<
        ReturnType<typeof resolveContentReferences>
      >,
    };
  }

  const [threadSummaryResult, threadActivityResult] = await Promise.allSettled([
    getThreadSummary(rootEventId, "shortTtl"),
    getThreadActivity(rootEventId, "shortTtl", { cursor: activityCursor }),
  ]);

  const threadSummaryPayload =
    threadSummaryResult.status === "fulfilled" ? threadSummaryResult.value : null;
  const threadActivityPayload =
    threadActivityResult.status === "fulfilled" ? threadActivityResult.value : null;
  const activity = threadActivityPayload?.activity ?? [];

  let authorsByPubkey: Record<string, Profile> = {};
  try {
    authorsByPubkey = await fetchProfilesByPubkey(
      listHydratablePubkeys(activity.flatMap((note) => (note.pubkey ? [note.pubkey] : []))),
      "shortTtl"
    );
  } catch {
    authorsByPubkey = {};
  }
  const contentResolution = await resolveReferencesWithAuthors(activity, authorsByPubkey);

  return {
    activity,
    activityNextCursor: threadActivityPayload?.next_cursor,
    authorsByPubkey,
    contentResolution,
    includeThreadActivity: true,
    threadActivityPayload,
    threadSummaryPayload,
  };
}

export async function loadNoteRelatedData(
  eventId: string,
  resolvedSearchParams: Record<string, string | string[] | undefined>
) {
  const { relatedCursor, includeRelatedNotes } = readContextFlags(resolvedSearchParams);
  if (!includeRelatedNotes) {
    return {
      authorsByPubkey: {} as Record<string, Profile>,
      contentResolution: { profilesByPubkey: {}, eventsById: {} } as Awaited<
        ReturnType<typeof resolveContentReferences>
      >,
      includeRelatedNotes: false,
      relatedNextCursor: undefined as string | undefined,
      relatedNotes: [] as EventRecord[],
      relatedPayload: null,
    };
  }

  let relatedPayload: Awaited<ReturnType<typeof getRelatedNotes>> | null = null;
  try {
    relatedPayload = await getRelatedNotes(eventId, "shortTtl", { cursor: relatedCursor });
  } catch {
    relatedPayload = null;
  }

  const relatedNotes = (relatedPayload?.related ?? []).filter((note) => note.id !== eventId);
  let authorsByPubkey: Record<string, Profile> = {};
  try {
    authorsByPubkey = await fetchProfilesByPubkey(
      listHydratablePubkeys(relatedNotes.flatMap((note) => (note.pubkey ? [note.pubkey] : []))),
      "shortTtl"
    );
  } catch {
    authorsByPubkey = {};
  }
  const contentResolution = await resolveReferencesWithAuthors(relatedNotes, authorsByPubkey);

  return {
    authorsByPubkey,
    contentResolution,
    includeRelatedNotes: true,
    relatedNextCursor: relatedPayload?.next_cursor,
    relatedNotes,
    relatedPayload,
  };
}

/** Full loader kept for unit tests and any non-streaming callers. */
export async function loadNotePageData(
  eventId: string,
  resolvedSearchParams: Record<string, string | string[] | undefined>
) {
  const flags = readContextFlags(resolvedSearchParams);
  const focal = await loadNoteFocalData(eventId);
  const thread = focal.deferRelatedReads
    ? deferredThread("")
    : await loadNoteThreadData(eventId, resolvedSearchParams);
  const rootEventId = focal.rootEventId ?? thread.rootEventId ?? eventId;
  const optionalParams = thread.rateLimited ? {} : resolvedSearchParams;
  const [related, activityData] = await Promise.all([
    loadNoteRelatedData(eventId, optionalParams),
    loadNoteActivityData(rootEventId, optionalParams),
  ]);

  const authorsByPubkey = {
    ...focal.authorsByPubkey,
    ...thread.authorsByPubkey,
    ...activityData.authorsByPubkey,
    ...related.authorsByPubkey,
  };
  const contentResolution = {
    profilesByPubkey: {
      ...focal.contentResolution.profilesByPubkey,
      ...thread.contentResolution.profilesByPubkey,
      ...authorsByPubkey,
    },
    eventsById: {
      ...focal.contentResolution.eventsById,
      ...thread.contentResolution.eventsById,
    },
  };

  const semantics = extractNativeApiSemantics(
    focal.noteSummary,
    focal.eventSeenOnPayload,
    focal.eventCountsPayload,
    thread.threadPayload,
    thread.ancestorsPayload,
    thread.repliesPayload,
    activityData.threadSummaryPayload,
    activityData.threadActivityPayload,
    related.relatedPayload,
    focal.eventPayload
  );

  return {
    activity: activityData.activity,
    activityNextCursor: activityData.activityNextCursor,
    ancestors: thread.ancestors,
    ancestorsPayload: thread.ancestorsPayload,
    authorsByPubkey,
    contentResolution,
    currentSearchParams: flags.currentSearchParams,
    errorMessage: [focal.errorMessage, thread.errorMessage].filter(Boolean).join(" | "),
    eventCountsPayload: focal.eventCountsPayload,
    eventPayload: focal.eventPayload,
    eventSeenOnPayload: focal.eventSeenOnPayload,
    focal: focal.focal ?? thread.threadPayload?.root,
    includeRelatedNotes: related.includeRelatedNotes,
    includeThreadActivity: activityData.includeThreadActivity,
    missingAncestorIds: thread.missingAncestorIds,
    noteSummary: focal.noteSummary,
    relatedNextCursor: related.relatedNextCursor,
    relatedNotes: related.relatedNotes,
    relatedPayload: related.relatedPayload,
    replies: thread.replies,
    repliesNextCursor: thread.repliesNextCursor,
    repliesPayload: thread.repliesPayload,
    resolvedAuthor: focal.resolvedAuthor,
    semantics,
    summaryProvenance: focal.summaryProvenance,
    threadActivityPayload: activityData.threadActivityPayload,
    threadPayload: thread.threadPayload,
    threadSummaryPayload: activityData.threadSummaryPayload,
  };
}
