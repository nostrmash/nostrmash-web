import { cache } from "react";

import { isApiError, rateLimitNotice } from "@/lib/api/errors";
import { resolvePubkeyParam } from "@/lib/routing/params";
import { notePublicSectionError } from "@/lib/caching/note-section-error";
import { isRecord } from "@/lib/api/normalize/helpers";
import {
  getAuthorEvents,
  getAuthorReactions,
  getAuthorReplies,
  getAuthorZaps,
  getEventsBatch,
  getProfile,
  getProfileSummary,
  getRelatedProfiles,
  getUserBookmarks,
  getUserHighlights,
  getUserLiveActivities,
  getUserLongForm,
  getUserMedia,
  getUserMuteList,
  getUserMutedBy,
  getUserPins,
} from "@/lib/api/endpoints";
import {
  extractNativeApiSemantics,
  filterAuthoredNotes,
  normalizeEventRecords,
  normalizeProfiles,
} from "@/lib/api/normalize";
import {
  extractEventAuthorPubkeys,
  fetchEventsById,
  fetchProfilesByPubkey,
} from "@/lib/api/profile-hydration";
import { hydrateArticleRecords } from "@/lib/discover/hydrate-articles";
import { summarizeLoadErrors, toUserFacingErrorMessage } from "@/lib/errors/user-message";
import {
  buildProfileActivityContinuationHref,
  buildProfileActivityTabHref,
  isProfileSurfaceTab,
  parseProfileActivityTab,
  profileFetchedTab,
  PROFILE_ACTIVITY_TABS,
  type ProfileActivityTab,
} from "@/lib/profile/activity-tabs";
import {
  buildContinuationHref,
  readSearchParam,
  toUrlSearchParams,
} from "@/lib/search-params/pagination";
import { getLivePresentation } from "@/lib/notes/live-activity";
import { isReusableEvent, resolveContentReferences } from "@/lib/notes/resolve-content-refs";
import { resolveReplyParent } from "@/lib/notes/thread-tree";
import type { EventRecord, PinItem, Profile } from "@/lib/types/api";

const getProfileSummaryByKey = cache(async (pubkeyOrNpub: string) =>
  getProfileSummary(pubkeyOrNpub, "shortTtl", {
    includeRecentNotes: false,
    includeRisingProfiles: false,
    includeDisplay: true,
    includeReportCount: true,
    explicitLookupStatus: true,
  })
);

export function getProfileSummaryCached(pubkeyOrNpub: string) {
  return getProfileSummaryByKey(resolvePubkeyParam(pubkeyOrNpub) ?? pubkeyOrNpub);
}

function hasIdentityMetadata(profile: Profile | null | undefined): boolean {
  if (!profile) return false;
  return [
    profile.display_name,
    profile.name,
    profile.about,
    profile.picture,
    profile.nip05,
    profile.lud16,
    profile.website,
  ].some((value) => typeof value === "string" && value.trim().length > 0);
}

function isNotFoundReason(reason: unknown): boolean {
  return isApiError(reason)
    ? reason.isNotFound
    : reason instanceof Error && /API 404:/i.test(reason.message);
}

function mergeProfile(
  summaryProfile: Profile | null,
  enrichedProfile: Profile | null
): Profile | null {
  if (!summaryProfile && !enrichedProfile) return null;
  if (!summaryProfile) return enrichedProfile;
  if (!enrichedProfile) return summaryProfile;
  return {
    ...enrichedProfile,
    ...summaryProfile,
    pubkey: summaryProfile.pubkey || enrichedProfile.pubkey,
  };
}

export function selectedProfileTab(
  resolvedSearchParams: Record<string, string | string[] | undefined>
) {
  return parseProfileActivityTab(
    readSearchParam(resolvedSearchParams, "tab") ??
      readSearchParam(resolvedSearchParams, "activity")
  );
}

function readActivitySearchParams(
  resolvedSearchParams: Record<string, string | string[] | undefined>,
  focused: boolean
) {
  const notesCursor = readSearchParam(resolvedSearchParams, "notes_cursor");
  const repliesCursor = readSearchParam(resolvedSearchParams, "replies_cursor");
  const reactionsCursor = readSearchParam(resolvedSearchParams, "reactions_cursor");
  const zapsCursor = readSearchParam(resolvedSearchParams, "zaps_cursor");
  const longFormCursor = readSearchParam(resolvedSearchParams, "long_form_cursor");
  const mediaCursor = readSearchParam(resolvedSearchParams, "media_cursor");
  const bookmarksCursor = readSearchParam(resolvedSearchParams, "bookmarks_cursor");
  const highlightsCursor = readSearchParam(resolvedSearchParams, "highlights_cursor");
  const liveCursor = readSearchParam(resolvedSearchParams, "live_cursor");
  const pinsCursor = readSearchParam(resolvedSearchParams, "pins_cursor");
  const muteListCursor = readSearchParam(resolvedSearchParams, "mute_list_cursor");
  const mutedByCursor = readSearchParam(resolvedSearchParams, "muted_by_cursor");
  const selectedTab = selectedProfileTab(resolvedSearchParams);
  const activityTab = profileFetchedTab(selectedTab);
  return {
    activityTab,
    selectedTab,
    notesCursor,
    repliesCursor,
    reactionsCursor,
    zapsCursor,
    longFormCursor,
    mediaCursor,
    bookmarksCursor,
    highlightsCursor,
    liveCursor,
    pinsCursor,
    muteListCursor,
    mutedByCursor,
    shouldLoadReplies: activityTab === "replies" || (!focused && typeof repliesCursor === "string"),
    shouldLoadReactions:
      activityTab === "reactions" || (!focused && typeof reactionsCursor === "string"),
    shouldLoadZaps: activityTab === "zaps" || (!focused && typeof zapsCursor === "string"),
    shouldLoadLongForm:
      activityTab === "long_form" || (!focused && typeof longFormCursor === "string"),
    shouldLoadMedia: activityTab === "media" || (!focused && typeof mediaCursor === "string"),
    shouldLoadBookmarks:
      activityTab === "bookmarks" || (!focused && typeof bookmarksCursor === "string"),
    shouldLoadHighlights:
      activityTab === "highlights" || (!focused && typeof highlightsCursor === "string"),
    shouldLoadLive: activityTab === "live" || (!focused && typeof liveCursor === "string"),
    shouldLoadPins: activityTab === "pins" || (!focused && typeof pinsCursor === "string"),
    shouldLoadMuteList:
      activityTab === "mute_list" || (!focused && typeof muteListCursor === "string"),
    shouldLoadMutedBy:
      activityTab === "muted_by" || (!focused && typeof mutedByCursor === "string"),
  };
}

/**
 * Fast path: summary + optional profile enrichment only.
 *
 * `notFound` is true when the API has never seen this pubkey (summary 404 and
 * no enrichment either). Callers should turn that into a real 404 response
 * rather than rendering an empty shell with a 200.
 */
export async function loadProfileFocalData(pubkeyOrNpub: string) {
  const errors: string[] = [];
  let summary: Awaited<ReturnType<typeof getProfileSummary>> | null = null;
  let profileEnrichment: Awaited<ReturnType<typeof getProfile>> | null = null;
  let summaryNotFound = false;
  let completedMiss = false;
  let lookupUnavailable = false;

  try {
    summary = await getProfileSummaryCached(pubkeyOrNpub);
  } catch (error) {
    if (isNotFoundReason(error)) {
      summaryNotFound = true;
      completedMiss = isApiError(error) && error.isCompletedProfileMiss;
    } else {
      lookupUnavailable = true;
      await notePublicSectionError("section_panel", error);
      errors.push(
        rateLimitNotice(error) ?? toUserFacingErrorMessage(error, "Failed to load profile summary.")
      );
    }
  }

  const summaryRecord = isRecord(summary) ? summary : null;
  const summaryProfile = summary ? (summary.profile ?? (summary as unknown as Profile)) : null;
  const lookupKey =
    summaryProfile?.pubkey ?? summary?.pubkey ?? resolvePubkeyParam(pubkeyOrNpub) ?? pubkeyOrNpub;
  const profileRoute = `/profiles/${encodeURIComponent(pubkeyOrNpub)}`;

  const shouldEnrichProfile =
    !lookupUnavailable && !completedMiss && !hasIdentityMetadata(summaryProfile);
  if (shouldEnrichProfile) {
    try {
      profileEnrichment = await getProfile(lookupKey, "shortTtl", { explicitLookupStatus: true });
    } catch (error) {
      if (!isNotFoundReason(error)) {
        lookupUnavailable = true;
        await notePublicSectionError("section_panel", error);
        errors.push(
          rateLimitNotice(error) ??
            toUserFacingErrorMessage(error, "Failed to enrich profile metadata.")
        );
      }
    }
  }

  const profile = mergeProfile(summaryProfile, profileEnrichment);
  const notFound = summaryNotFound && !profileEnrichment && !lookupUnavailable;
  if (summaryNotFound && profileEnrichment) {
    // Summary 404 but enrichment found the profile — the summary projection is
    // lagging. Render what we have and say so.
    errors.push("Profile summary is not available yet; showing basic metadata only.");
  }
  const semantics = extractNativeApiSemantics(summary, profileEnrichment);
  const about = typeof profile?.about === "string" ? profile.about : "";
  const contentResolution =
    !lookupUnavailable && about.length > 0
      ? await resolveContentReferences([about]).catch(() => undefined)
      : undefined;

  return {
    summary,
    summaryRecord,
    profile,
    lookupKey,
    profileEnrichment,
    semantics,
    contentResolution,
    errorMessage: summarizeLoadErrors(errors) ?? "",
    profileRoute,
    lookupUnavailable,
    notFound,
  };
}

export async function loadProfileActivityData(
  {
    lookupKey,
    profile,
    profileRoute,
    summaryRecord,
  }: {
    lookupKey: string;
    profile: Profile | null;
    profileRoute: string;
    summaryRecord: Record<string, unknown> | null;
  },
  resolvedSearchParams: Record<string, string | string[] | undefined>,
  options?: { focused?: boolean }
) {
  const params = readActivitySearchParams(resolvedSearchParams, options?.focused === true);
  const shouldLoadNotes =
    options?.focused === true
      ? params.selectedTab === "notes"
      : !isProfileSurfaceTab(params.activityTab);
  const currentSearchParams = toUrlSearchParams(resolvedSearchParams);
  const errors: string[] = [];

  let authoredNotesPayload: Awaited<ReturnType<typeof getAuthorEvents>> | null = null;
  let authoredRepliesPayload: Awaited<ReturnType<typeof getAuthorReplies>> | null = null;
  let authoredReactionsPayload: Awaited<ReturnType<typeof getAuthorReactions>> | null = null;
  let authoredZapsPayload: Awaited<ReturnType<typeof getAuthorZaps>> | null = null;
  let longFormPayload: Awaited<ReturnType<typeof getUserLongForm>> | null = null;
  let mediaPayload: Awaited<ReturnType<typeof getUserMedia>> | null = null;
  let bookmarksPayload: Awaited<ReturnType<typeof getUserBookmarks>> | null = null;
  let highlightsPayload: Awaited<ReturnType<typeof getUserHighlights>> | null = null;
  let livePayload: Awaited<ReturnType<typeof getUserLiveActivities>> | null = null;
  let pinsPayload: Awaited<ReturnType<typeof getUserPins>> | null = null;
  let muteListPayload: Awaited<ReturnType<typeof getUserMuteList>> | null = null;
  let mutedByPayload: Awaited<ReturnType<typeof getUserMutedBy>> | null = null;

  const [
    notesResult,
    repliesResult,
    reactionsResult,
    zapsResult,
    longFormResult,
    mediaResult,
    bookmarksResult,
    highlightsResult,
    liveResult,
    pinsResult,
    muteListResult,
    mutedByResult,
  ] = await Promise.allSettled([
    // kind=1 keeps reposts/reactions/long-form from consuming the notes-tab
    // budget; filterAuthoredNotes below still removes kind-1 replies.
    shouldLoadNotes
      ? getAuthorEvents(lookupKey, "shortTtl", { cursor: params.notesCursor, kind: 1 })
      : Promise.resolve(null),
    params.shouldLoadReplies
      ? getAuthorReplies(lookupKey, "shortTtl", { cursor: params.repliesCursor })
      : Promise.resolve(null),
    params.shouldLoadReactions
      ? getAuthorReactions(lookupKey, "shortTtl", { cursor: params.reactionsCursor })
      : Promise.resolve(null),
    params.shouldLoadZaps
      ? getAuthorZaps(lookupKey, "shortTtl", { cursor: params.zapsCursor })
      : Promise.resolve(null),
    params.shouldLoadLongForm
      ? getUserLongForm(lookupKey, "shortTtl", { cursor: params.longFormCursor })
      : Promise.resolve(null),
    params.shouldLoadMedia
      ? getUserMedia(lookupKey, "shortTtl", { cursor: params.mediaCursor })
      : Promise.resolve(null),
    params.shouldLoadBookmarks
      ? getUserBookmarks(lookupKey, "shortTtl", { cursor: params.bookmarksCursor })
      : Promise.resolve(null),
    params.shouldLoadHighlights
      ? getUserHighlights(lookupKey, "shortTtl", { cursor: params.highlightsCursor })
      : Promise.resolve(null),
    params.shouldLoadLive
      ? getUserLiveActivities(lookupKey, "shortTtl", { cursor: params.liveCursor })
      : Promise.resolve(null),
    params.shouldLoadPins
      ? getUserPins(lookupKey, "shortTtl", { cursor: params.pinsCursor })
      : Promise.resolve(null),
    params.shouldLoadMuteList
      ? getUserMuteList(lookupKey, "shortTtl", { cursor: params.muteListCursor })
      : Promise.resolve(null),
    params.shouldLoadMutedBy
      ? getUserMutedBy(lookupKey, "shortTtl", { cursor: params.mutedByCursor })
      : Promise.resolve(null),
  ]);

  if (notesResult.status === "fulfilled") {
    authoredNotesPayload = notesResult.value;
  } else if (!isNotFoundReason(notesResult.reason)) {
    errors.push(toUserFacingErrorMessage(notesResult.reason, "Failed to load recent notes."));
  }
  if (repliesResult.status === "fulfilled") {
    authoredRepliesPayload = repliesResult.value;
  } else if (params.shouldLoadReplies && !isNotFoundReason(repliesResult.reason)) {
    errors.push(toUserFacingErrorMessage(repliesResult.reason, "Failed to load recent replies."));
  }
  if (reactionsResult.status === "fulfilled") {
    authoredReactionsPayload = reactionsResult.value;
  } else if (params.shouldLoadReactions && !isNotFoundReason(reactionsResult.reason)) {
    errors.push(
      toUserFacingErrorMessage(reactionsResult.reason, "Failed to load recent reactions.")
    );
  }
  if (zapsResult.status === "fulfilled") {
    authoredZapsPayload = zapsResult.value;
  } else if (params.shouldLoadZaps && !isNotFoundReason(zapsResult.reason)) {
    errors.push(toUserFacingErrorMessage(zapsResult.reason, "Failed to load recent zaps."));
  }
  if (longFormResult.status === "fulfilled") {
    longFormPayload = longFormResult.value;
  } else if (params.shouldLoadLongForm && !isNotFoundReason(longFormResult.reason)) {
    errors.push(
      toUserFacingErrorMessage(longFormResult.reason, "Failed to load long-form articles.")
    );
  }
  if (mediaResult.status === "fulfilled") {
    mediaPayload = mediaResult.value;
  } else if (params.shouldLoadMedia && !isNotFoundReason(mediaResult.reason)) {
    errors.push(toUserFacingErrorMessage(mediaResult.reason, "Failed to load media."));
  }
  if (bookmarksResult.status === "fulfilled") {
    bookmarksPayload = bookmarksResult.value;
  } else if (params.shouldLoadBookmarks && !isNotFoundReason(bookmarksResult.reason)) {
    errors.push(toUserFacingErrorMessage(bookmarksResult.reason, "Failed to load bookmarks."));
  }
  if (highlightsResult.status === "fulfilled") {
    highlightsPayload = highlightsResult.value;
  } else if (params.shouldLoadHighlights && !isNotFoundReason(highlightsResult.reason)) {
    errors.push(toUserFacingErrorMessage(highlightsResult.reason, "Failed to load highlights."));
  }
  if (liveResult.status === "fulfilled") {
    livePayload = liveResult.value;
  } else if (params.shouldLoadLive && !isNotFoundReason(liveResult.reason)) {
    errors.push(toUserFacingErrorMessage(liveResult.reason, "Failed to load live activities."));
  }
  if (pinsResult.status === "fulfilled") {
    pinsPayload = pinsResult.value;
  } else if (params.shouldLoadPins && !isNotFoundReason(pinsResult.reason)) {
    errors.push(toUserFacingErrorMessage(pinsResult.reason, "Failed to load pins."));
  }
  if (muteListResult.status === "fulfilled") {
    muteListPayload = muteListResult.value;
  } else if (params.shouldLoadMuteList && !isNotFoundReason(muteListResult.reason)) {
    errors.push(toUserFacingErrorMessage(muteListResult.reason, "Failed to load mute list."));
  }
  if (mutedByResult.status === "fulfilled") {
    mutedByPayload = mutedByResult.value;
  } else if (params.shouldLoadMutedBy && !isNotFoundReason(mutedByResult.reason)) {
    errors.push(
      toUserFacingErrorMessage(mutedByResult.reason, "Failed to load muted-by accounts.")
    );
  }

  let notes = filterAuthoredNotes(authoredNotesPayload?.events ?? []);
  if (shouldLoadNotes && !params.notesCursor && notesResult.status === "rejected") {
    // Older APIs can include previews even on compact summaries. Only read the
    // full first-page fallback if the authoritative feed was unavailable.
    let previews = summaryRecord?.recent_note_previews ?? summaryRecord?.recent_notes;
    if (!Array.isArray(previews)) {
      const fallback = await getProfileSummary(lookupKey, "shortTtl", {
        includeRisingProfiles: false,
      }).catch(() => null);
      previews = fallback?.recent_note_previews ?? fallback?.recent_notes;
    }
    notes = filterAuthoredNotes(normalizeEventRecords(previews));
  }
  const replies = authoredRepliesPayload?.replies ?? [];
  const reactions = authoredReactionsPayload?.reactions ?? [];
  const zaps = authoredZapsPayload?.zaps ?? [];
  const longFormArticles = await hydrateArticleRecords(longFormPayload?.articles ?? []);
  const mediaEvents = mediaPayload?.events ?? [];
  const bookmarks = bookmarksPayload?.events ?? [];
  const highlights = highlightsPayload?.highlights ?? [];
  const liveEvents = livePayload?.events ?? [];
  const pins: PinItem[] = pinsPayload?.items ?? [];
  const pinEventIds = pins.flatMap((pin) => (pin.tag === "e" ? [pin.value] : []));
  const pinnedEventsById =
    pinEventIds.length > 0 ? await fetchEventsById(pinEventIds, "shortTtl") : {};
  const mutedProfiles = muteListPayload?.profiles ?? [];
  const mutedByProfiles = await withProfileIdentity(mutedByPayload?.profiles ?? []);

  const activityTabs = PROFILE_ACTIVITY_TABS.map((tab) => ({
    id: tab.id,
    label: tab.label,
    href: buildProfileActivityTabHref(profileRoute, currentSearchParams, tab.id),
  }));
  const activityPayload: Partial<Record<ProfileActivityTab, unknown>> = {
    notes: authoredNotesPayload,
    replies: authoredRepliesPayload,
    reactions: authoredReactionsPayload,
    zaps: authoredZapsPayload,
    long_form: longFormPayload,
    media: mediaPayload,
    bookmarks: bookmarksPayload,
    highlights: highlightsPayload,
    live: livePayload,
    pins: pinsPayload,
    mute_list: muteListPayload,
    muted_by: mutedByPayload,
  };
  const activeNextCursor = extractNativeApiSemantics(
    activityPayload[params.activityTab]
  ).next_cursor;
  const activeContinuationHref = buildProfileActivityContinuationHref(
    profileRoute,
    currentSearchParams,
    params.activityTab,
    activeNextCursor
  );

  const embeddedTargets: Record<string, EventRecord> = {};
  const targetIds = new Set<string>();
  for (const entry of [...reactions, ...zaps]) {
    const embedded = entry.target_event ?? entry.target_note;
    if (embedded?.id) {
      const id = embedded.id.toLowerCase();
      targetIds.add(id);
      if (isReusableEvent(embedded)) embeddedTargets[id] = embedded;
    }
    if (entry.target_event_id) targetIds.add(entry.target_event_id.toLowerCase());
  }
  const missingIds = [...targetIds].filter((id) => !embeddedTargets[id]);
  const targetNotesById = missingIds.length
    ? { ...embeddedTargets, ...(await fetchEventsById(missingIds, "shortTtl")) }
    : embeddedTargets;
  const targetNoteAuthorsByPubkey =
    Object.keys(targetNotesById).length > 0
      ? await fetchProfilesByPubkey(
          extractEventAuthorPubkeys(Object.values(targetNotesById)),
          "shortTtl"
        )
      : {};

  const liveParticipantPubkeys = liveEvents.flatMap(
    (event) =>
      getLivePresentation(event)?.participants.map((participant) => participant.pubkey) ?? []
  );
  const eventListAuthorPubkeys = [
    ...extractEventAuthorPubkeys([
      ...longFormArticles,
      ...mediaEvents,
      ...bookmarks,
      ...highlights,
      ...liveEvents,
      ...Object.values(pinnedEventsById),
    ]),
    ...liveParticipantPubkeys,
  ];
  const eventListAuthorsByPubkey =
    eventListAuthorPubkeys.length > 0
      ? await fetchProfilesByPubkey(eventListAuthorPubkeys, "shortTtl")
      : {};

  const replyParentsById = await loadReplyParents(replies);
  const parentAuthorKeys = extractEventAuthorPubkeys(Object.values(replyParentsById)).filter(
    (key) => key.toLowerCase() !== profile?.pubkey?.toLowerCase()
  );
  const replyParentAuthorsByPubkey = parentAuthorKeys.length
    ? await fetchProfilesByPubkey(parentAuthorKeys, "shortTtl")
    : {};
  const notesAuthorMap =
    profile?.pubkey && profile.pubkey.length > 0
      ? { [profile.pubkey.toLowerCase()]: profile }
      : undefined;
  const activeTabMeta = PROFILE_ACTIVITY_TABS.find((tab) => tab.id === params.activityTab);
  const activeTabError = (() => {
    const failure = (result: PromiseSettledResult<unknown>, loaded: boolean, fallback: string) => {
      if (!loaded || result.status !== "rejected" || isNotFoundReason(result.reason)) return null;
      return toUserFacingErrorMessage(result.reason, fallback);
    };
    switch (params.activityTab) {
      case "notes":
        return failure(notesResult, shouldLoadNotes, "Failed to load recent notes.");
      case "replies":
        return failure(repliesResult, params.shouldLoadReplies, "Failed to load recent replies.");
      case "reactions":
        return failure(
          reactionsResult,
          params.shouldLoadReactions,
          "Failed to load recent reactions."
        );
      case "zaps":
        return failure(zapsResult, params.shouldLoadZaps, "Failed to load recent zaps.");
      case "long_form":
        return failure(
          longFormResult,
          params.shouldLoadLongForm,
          "Failed to load long-form articles."
        );
      case "media":
        return failure(mediaResult, params.shouldLoadMedia, "Failed to load media.");
      case "bookmarks":
        return failure(bookmarksResult, params.shouldLoadBookmarks, "Failed to load bookmarks.");
      case "highlights":
        return failure(highlightsResult, params.shouldLoadHighlights, "Failed to load highlights.");
      case "live":
        return failure(liveResult, params.shouldLoadLive, "Failed to load live activities.");
      case "pins":
        return failure(pinsResult, params.shouldLoadPins, "Failed to load pins.");
      case "mute_list":
        return failure(muteListResult, params.shouldLoadMuteList, "Failed to load mute list.");
      case "muted_by":
        return failure(
          mutedByResult,
          params.shouldLoadMutedBy,
          "Failed to load muted-by accounts."
        );
      case "interests":
      case "lists":
      case "labels":
      case "identities":
      case "moderation":
      case "graph":
      case "zap_stats":
        return null;
    }
  })();

  return {
    activityTab: params.activityTab,
    selectedTab: params.selectedTab,
    activityTabs,
    activeContinuationHref,
    activeNextCursor,
    activeTabMeta,
    authoredNotesPayload,
    authoredReactionsPayload,
    authoredRepliesPayload,
    authoredZapsPayload,
    bookmarks,
    bookmarksPayload,
    activeTabError,
    errorMessage: summarizeLoadErrors(errors) ?? "",
    eventListAuthorsByPubkey,
    highlights,
    highlightsPayload,
    liveEvents,
    livePayload,
    longFormArticles,
    longFormPayload,
    mediaEvents,
    mediaPayload,
    pins,
    pinnedEventsById,
    pinsPayload,
    muteListPayload,
    mutedByPayload,
    mutedByProfiles,
    mutedProfiles,
    notes,
    notesAuthorMap,
    reactions,
    replies,
    replyParentAuthorsByPubkey,
    replyParentsById,
    targetNoteAuthorsByPubkey,
    targetNotesById,
    zaps,
  };
}

async function withProfileIdentity(profiles: Profile[]): Promise<Profile[]> {
  const sparse = profiles.filter((profile) => {
    const display = typeof profile.display_name === "string" ? profile.display_name.trim() : "";
    const name = typeof profile.name === "string" ? profile.name.trim() : "";
    return display.length === 0 && name.length === 0;
  });
  if (sparse.length === 0) return profiles;
  const hydrated = await fetchProfilesByPubkey(
    sparse.map((profile) => profile.pubkey),
    "shortTtl"
  );
  return profiles.map((profile) => {
    const key = typeof profile.pubkey === "string" ? profile.pubkey.toLowerCase() : "";
    const extra = key ? hydrated[key] : undefined;
    if (!extra) return profile;
    return { ...profile, ...extra, pubkey: profile.pubkey };
  });
}

async function loadReplyParents(replies: EventRecord[]): Promise<Record<string, EventRecord>> {
  const parentIds = Array.from(
    new Set(
      replies.flatMap((reply) => {
        const id = resolveReplyParent(reply);
        return id ? [id] : [];
      })
    )
  );
  if (parentIds.length === 0) return {};
  const onPage = new Map(
    replies
      .filter((reply) => reply.id && typeof reply.content === "string" && reply.pubkey)
      .map((reply) => [reply.id.toLowerCase(), reply])
  );
  const byId: Record<string, EventRecord> = {};
  const missing = parentIds.filter((id) => {
    const parent = onPage.get(id.toLowerCase());
    if (!parent) return true;
    byId[id.toLowerCase()] = parent;
    return false;
  });
  if (missing.length) {
    const result = await getEventsBatch(missing, "shortTtl").catch(() => undefined);
    for (const event of result?.events ?? []) {
      if (event.id) byId[event.id.toLowerCase()] = event;
    }
  }
  return byId;
}

export async function loadProfileDiscoveryData(
  {
    lookupKey,
    summaryRecord,
    profileRoute,
  }: {
    lookupKey: string;
    summaryRecord: Record<string, unknown> | null;
    profileRoute: string;
  },
  resolvedSearchParams: Record<string, string | string[] | undefined>,
  options?: { deferUnrequestedFallback?: boolean }
) {
  const relatedProfilesCursor = readSearchParam(resolvedSearchParams, "related_profiles_cursor");
  const currentSearchParams = toUrlSearchParams(resolvedSearchParams);
  const errors: string[] = [];

  const summaryRelatedDiscovery = isRecord(summaryRecord?.related_discovery)
    ? summaryRecord.related_discovery
    : null;
  const summaryRelatedProfiles = normalizeProfiles(summaryRelatedDiscovery?.related_profiles);

  const confirmedEmpty =
    summaryRecord?.partial === false &&
    Array.isArray(summaryRelatedDiscovery?.related_profiles) &&
    summaryRelatedDiscovery.related_profiles.length === 0;
  const needsFallback = summaryRelatedProfiles.length === 0 && !confirmedEmpty;
  const deferredFallback =
    needsFallback &&
    options?.deferUnrequestedFallback === true &&
    !relatedProfilesCursor &&
    readSearchParam(resolvedSearchParams, "related") !== "1";
  const usingFallbackEndpoint =
    Boolean(relatedProfilesCursor) || (needsFallback && !deferredFallback);
  const relatedQuery = new URLSearchParams(currentSearchParams);
  relatedQuery.set("related", "1");
  const relatedFallbackHref = deferredFallback
    ? `${profileRoute}?${relatedQuery}#related-profiles`
    : undefined;

  let relatedProfilesFallbackPayload: Awaited<ReturnType<typeof getRelatedProfiles>> | null = null;

  const [relatedFallbackResult] = await Promise.allSettled([
    usingFallbackEndpoint
      ? getRelatedProfiles(lookupKey, "shortTtl", { cursor: relatedProfilesCursor })
      : Promise.resolve(null),
  ]);

  if (relatedFallbackResult.status === "fulfilled") {
    relatedProfilesFallbackPayload = relatedFallbackResult.value;
  } else if (usingFallbackEndpoint && !isNotFoundReason(relatedFallbackResult.reason)) {
    errors.push(
      toUserFacingErrorMessage(relatedFallbackResult.reason, "Failed to load related profiles.")
    );
  }

  const fallbackSemantics = extractNativeApiSemantics(relatedProfilesFallbackPayload);
  // The /related endpoint tells us when it substituted a generic list (today:
  // trending) for genuine adjacency. Surface that so the UI never presents a
  // fallback as "related".
  const relatedDegraded = usingFallbackEndpoint && fallbackSemantics.degraded === true;
  const relatedSource: "summary" | "related" | "trending-fallback" = !usingFallbackEndpoint
    ? "summary"
    : relatedDegraded
      ? "trending-fallback"
      : "related";
  const relatedDegradedReason = relatedDegraded ? fallbackSemantics.degraded_reason : undefined;

  const subjectPubkey = lookupKey.toLowerCase();
  const relatedProfiles = (
    usingFallbackEndpoint
      ? (relatedProfilesFallbackPayload?.related_profiles ?? [])
      : summaryRelatedProfiles
  ).filter((entry) => entry.pubkey.toLowerCase() !== subjectPubkey);
  const relatedProfilesNextCursor = fallbackSemantics.next_cursor;
  const relatedProfilesContinuationHref = buildContinuationHref(
    profileRoute,
    currentSearchParams,
    "related_profiles_cursor",
    relatedProfilesNextCursor
  );

  return {
    errorMessage: summarizeLoadErrors(errors) ?? "",
    relatedProfiles,
    relatedFallbackHref,
    relatedSource,
    relatedDegradedReason,
    relatedProfilesContinuationHref,
    relatedProfilesFallbackPayload,
    relatedProfilesNextCursor,
  };
}

/** Full loader kept for unit tests and any non-streaming callers. */
export async function loadProfilePageData(
  pubkeyOrNpub: string,
  resolvedSearchParams: Record<string, string | string[] | undefined>
) {
  const focal = await loadProfileFocalData(pubkeyOrNpub);
  const [activity, discovery] = await Promise.all([
    loadProfileActivityData(
      {
        lookupKey: focal.lookupKey,
        profile: focal.profile,
        profileRoute: focal.profileRoute,
        summaryRecord: focal.summaryRecord,
      },
      resolvedSearchParams
    ),
    loadProfileDiscoveryData(
      {
        lookupKey: focal.lookupKey,
        summaryRecord: focal.summaryRecord,
        profileRoute: focal.profileRoute,
      },
      resolvedSearchParams
    ),
  ]);

  const semantics = extractNativeApiSemantics(
    focal.summary,
    focal.profileEnrichment,
    activity.authoredNotesPayload,
    activity.authoredRepliesPayload,
    activity.authoredReactionsPayload,
    activity.authoredZapsPayload
  );

  return {
    ...focal,
    ...activity,
    ...discovery,
    currentSearchParams: toUrlSearchParams(resolvedSearchParams),
    errorMessage:
      summarizeLoadErrors([focal.errorMessage, activity.errorMessage, discovery.errorMessage]) ??
      "",
    semantics,
  };
}
