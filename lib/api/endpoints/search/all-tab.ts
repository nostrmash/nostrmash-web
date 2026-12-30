import type { EventRecord, SearchResponse } from "@/lib/types/api";
import {
  extractNativeApiSemantics,
  normalizeEventRecords,
  normalizeHashtagEntries,
  normalizeProfiles,
} from "@/lib/api/normalize";
import type { CacheClass } from "@/lib/caching/policies";
import { isApiError, isApiTimeoutError } from "@/lib/api/http";
import {
  looksLikeEventIdentifier,
  looksLikeProfileIdentifier,
  normalizeRelayHints,
  toSearchCursor,
  type SearchQuery,
} from "@/lib/api/endpoints/shared";
import { resolveReportedTotals } from "@/lib/search/totals";
import { lookupNoteWithEngagement } from "@/lib/api/endpoints/search/engagement";
import {
  fetchSearch,
  fetchSearchNotes,
  fetchSearchProfiles,
  fetchSearchSuggest,
} from "@/lib/api/endpoints/search/fetchers";
import { dedupeProfiles, lookupSearchProfile } from "@/lib/api/endpoints/search/helpers";

function carriedFilters(query: SearchQuery) {
  return {
    correction: query.correction,
    lang: query.lang,
    window: query.window,
    sort: query.sort,
  };
}

function hasSuggestBundle(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.include) && record.include.map(String).includes("suggest")) {
    return true;
  }
  return (
    Array.isArray(record.suggested_profiles) ||
    Array.isArray(record.profile_suggestions) ||
    Array.isArray(record.suggested_hashtags)
  );
}

async function searchAllTabLegacy(
  query: SearchQuery,
  normalizedQueryText: string,
  normalizedProfileQueryText: string,
  cacheClass: CacheClass,
  searchResult: Settled<Awaited<ReturnType<typeof fetchSearch>>>,
  profileLookup?: ReturnType<typeof lookupSearchProfile>
): Promise<SearchResponse> {
  const [notesResult, profilesResult, suggestResult, directProfileResult, directNoteResult] =
    await Promise.allSettled([
      fetchSearchNotes(
        {
          q: normalizedQueryText,
          limit: query.limit,
          offset: 0,
          ...carriedFilters(query),
        },
        cacheClass
      ),
      fetchSearchProfiles(
        {
          q: normalizedProfileQueryText,
          limit: query.limit,
          offset: 0,
          ...carriedFilters(query),
        },
        cacheClass
      ),
      fetchSearchSuggest(
        {
          q: normalizedProfileQueryText,
          limit: Math.min(query.limit ?? 20, 20),
          ...carriedFilters(query),
        },
        cacheClass
      ),
      profileLookup ??
        (looksLikeProfileIdentifier(normalizedProfileQueryText)
          ? lookupSearchProfile(normalizedProfileQueryText, cacheClass)
          : Promise.resolve(null)),
      looksLikeEventIdentifier(normalizedQueryText)
        ? lookupNoteWithEngagement(normalizedQueryText, cacheClass)
        : Promise.resolve(null),
    ]);

  return mergeAllTabResults({
    query,
    searchResult,
    notesResult,
    profilesResult,
    suggestResult,
    directProfileResult,
    directNoteResult,
  });
}

type Settled<T> = PromiseSettledResult<T>;

function mergeAllTabResults(args: {
  query: SearchQuery;
  searchResult: Settled<Awaited<ReturnType<typeof fetchSearch>>>;
  notesResult?: Settled<Awaited<ReturnType<typeof fetchSearchNotes>>>;
  profilesResult?: Settled<Awaited<ReturnType<typeof fetchSearchProfiles>>>;
  suggestResult?: Settled<Awaited<ReturnType<typeof fetchSearchSuggest>>>;
  directProfileResult: Settled<Awaited<ReturnType<typeof lookupSearchProfile>>>;
  directNoteResult?: Settled<EventRecord | null>;
  exactBundleKey?: string;
}): SearchResponse {
  const {
    query,
    searchResult,
    notesResult,
    profilesResult,
    suggestResult,
    directProfileResult,
    directNoteResult,
    exactBundleKey,
  } = args;

  const notesFromSearch =
    searchResult.status === "fulfilled"
      ? normalizeEventRecords(searchResult.value.notes ?? searchResult.value.events)
      : [];
  const notesFromNotesSurface =
    notesResult?.status === "fulfilled" ? normalizeEventRecords(notesResult.value.notes) : [];
  const directNoteMatch =
    directNoteResult?.status === "fulfilled" && directNoteResult.value
      ? [directNoteResult.value]
      : [];
  const notes = Array.from(
    new Map(
      [
        ...(notesFromNotesSurface.length > 0 ? notesFromNotesSurface : notesFromSearch),
        ...directNoteMatch,
      ].map((note) => [note.id, note])
    ).values()
  );
  const profilesFromSearch =
    searchResult.status === "fulfilled" ? normalizeProfiles(searchResult.value.profiles) : [];
  const profilesFromProfilesSurface =
    profilesResult?.status === "fulfilled" ? normalizeProfiles(profilesResult.value.profiles) : [];
  const profiles = dedupeProfiles(
    profilesFromProfilesSurface.length > 0 ? profilesFromProfilesSurface : profilesFromSearch
  );
  const profileSuggestions =
    suggestResult?.status === "fulfilled"
      ? normalizeProfiles(suggestResult.value?.profiles ?? suggestResult.value?.suggested_profiles)
      : searchResult.status === "fulfilled"
        ? normalizeProfiles(
            searchResult.value?.profile_suggestions ?? searchResult.value?.suggested_profiles
          )
        : [];
  const hashtags =
    suggestResult?.status === "fulfilled"
      ? normalizeHashtagEntries(
          suggestResult.value?.hashtags ?? suggestResult.value?.suggested_hashtags
        )
      : searchResult.status === "fulfilled"
        ? normalizeHashtagEntries(
            searchResult.value?.hashtags ?? searchResult.value?.suggested_hashtags
          )
        : [];
  const relays =
    suggestResult?.status === "fulfilled"
      ? normalizeRelayHints(suggestResult.value?.relays)
      : searchResult.status === "fulfilled"
        ? normalizeRelayHints(searchResult.value?.relays)
        : [];
  const directProfile = exactBundleKey
    ? [...profilesFromSearch, ...profileSuggestions].find(
        (profile) => profile.pubkey.toLowerCase() === exactBundleKey
      )
    : directProfileResult.status === "fulfilled"
      ? directProfileResult.value
      : null;
  const directProfileMatch = directProfile ? [directProfile] : [];
  const mergedProfiles = dedupeProfiles([...profiles, ...directProfileMatch]);
  const uniqueSuggestions = dedupeProfiles(profileSuggestions);
  const promotedSuggestions =
    mergedProfiles.length === 0 && directProfileMatch.length === 0 ? uniqueSuggestions : [];
  const effectiveProfiles = dedupeProfiles([...mergedProfiles, ...promotedSuggestions]);
  const remainingSuggestions = uniqueSuggestions.filter(
    (profile) => !effectiveProfiles.some((candidate) => candidate.pubkey === profile.pubkey)
  );

  const surfaceErrors: NonNullable<SearchResponse["surface_errors"]> = {};
  // The combined exact lookup may finish just one side. Never copy raw
  // upstream diagnostics into user-facing errors or start another request.
  if (exactBundleKey && searchResult.status === "fulfilled") {
    const faults = searchResult.value.surface_errors;
    if (faults && typeof faults === "object") {
      if ("notes" in faults && faults.notes === "lookup_unavailable" && notes.length === 0)
        surfaceErrors.notes = "Notes search failed.";
      if (
        "profiles" in faults &&
        faults.profiles === "lookup_unavailable" &&
        mergedProfiles.length === 0
      )
        surfaceErrors.profiles = "Profiles search failed.";
    }
  }
  if (searchResult.status === "rejected") {
    surfaceErrors.search = "Search failed.";
  }
  if (
    notesResult?.status === "rejected" ||
    (directNoteResult?.status === "rejected" && notes.length === 0)
  ) {
    surfaceErrors.notes = "Notes search failed.";
  }
  if (
    profilesResult?.status === "rejected" ||
    (directProfileResult.status === "rejected" && mergedProfiles.length === 0)
  ) {
    surfaceErrors.profiles = "Profiles search failed.";
  }
  if (suggestResult?.status === "rejected") {
    surfaceErrors.suggest = "Suggest failed.";
  }

  if (
    searchResult.status === "rejected" &&
    notesResult?.status === "rejected" &&
    profilesResult?.status === "rejected" &&
    suggestResult?.status === "rejected"
  ) {
    throw new Error("All search surfaces failed for this query.");
  }

  const sourceSectionTotals = [searchResult, notesResult, profilesResult, suggestResult]
    .filter(
      (
        result
      ): result is PromiseFulfilledResult<{ section_totals?: SearchResponse["section_totals"] }> =>
        Boolean(result) && result!.status === "fulfilled"
    )
    .map((result) => result.value.section_totals)
    .find((entry) => entry !== undefined);

  const semantics = extractNativeApiSemantics(
    searchResult.status === "fulfilled" ? searchResult.value : undefined,
    notesResult?.status === "fulfilled" ? notesResult.value : undefined,
    profilesResult?.status === "fulfilled" ? profilesResult.value : undefined,
    suggestResult?.status === "fulfilled" ? suggestResult.value : undefined
  );
  const surfaceCursors = {
    search: searchResult.status === "fulfilled" ? toSearchCursor(searchResult.value) : undefined,
    notes: notesResult?.status === "fulfilled" ? toSearchCursor(notesResult.value) : undefined,
    profiles:
      profilesResult?.status === "fulfilled" ? toSearchCursor(profilesResult.value) : undefined,
    suggest:
      suggestResult?.status === "fulfilled" ? toSearchCursor(suggestResult.value) : undefined,
  } satisfies NonNullable<SearchResponse["surface_cursors"]>;
  const surfaceOffsets = {
    notes:
      notesResult?.status === "fulfilled" &&
      typeof query.limit === "number" &&
      notesFromNotesSurface.length >= query.limit
        ? notesFromNotesSurface.length
        : undefined,
    profiles:
      profilesResult?.status === "fulfilled" &&
      typeof query.limit === "number" &&
      profilesFromProfilesSurface.length >= query.limit
        ? profilesFromProfilesSurface.length
        : undefined,
  } satisfies NonNullable<SearchResponse["surface_offsets"]>;
  const errors = Object.values(surfaceErrors).filter(
    (value): value is string => typeof value === "string" && value.length > 0
  );
  const nextCursor =
    surfaceCursors.search ??
    surfaceCursors.notes ??
    surfaceCursors.profiles ??
    surfaceCursors.suggest ??
    semantics.next_cursor;
  const apiTotal =
    (searchResult.status === "fulfilled" ? searchResult.value.total : undefined) ??
    (notesResult?.status === "fulfilled" ? notesResult.value.total : undefined) ??
    (profilesResult?.status === "fulfilled" ? profilesResult.value.total : undefined);
  const reported = resolveReportedTotals({
    apiTotal,
    apiSectionTotals: sourceSectionTotals,
    page: {
      notes: notes.length,
      profiles: effectiveProfiles.length,
      profile_suggestions: remainingSuggestions.length,
      hashtags: hashtags.length,
      relays: relays.length,
    },
    limit: query.limit,
  });
  const correctedQuery =
    searchResult.status === "fulfilled" &&
    typeof searchResult.value.corrected_query === "string" &&
    searchResult.value.corrected_query.trim().length > 0
      ? searchResult.value.corrected_query.trim()
      : undefined;

  return {
    ...semantics,
    notes,
    profiles: effectiveProfiles,
    profile_suggestions: remainingSuggestions,
    hashtags,
    relays,
    next_cursor: nextCursor,
    surface_errors: Object.keys(surfaceErrors).length > 0 ? surfaceErrors : undefined,
    surface_cursors: Object.values(surfaceCursors).some((value) => typeof value === "string")
      ? surfaceCursors
      : undefined,
    surface_offsets: Object.values(surfaceOffsets).some((value) => typeof value === "number")
      ? surfaceOffsets
      : undefined,
    total: reported.total,
    totals_source: reported.totals_source,
    section_totals: reported.section_totals,
    corrected_query: correctedQuery,
    direct_note: exactBundleKey
      ? notes.find((note) => note.id.toLowerCase() === exactBundleKey)
      : directNoteMatch[0],
    direct_profile: directProfileMatch[0],
    errors: errors.length > 0 ? errors : undefined,
  } satisfies SearchResponse;
}

export async function searchAllTab(
  query: SearchQuery,
  normalizedQueryText: string,
  normalizedProfileQueryText: string,
  cacheClass: CacheClass
): Promise<SearchResponse> {
  const exactBundleKey = looksLikeEventIdentifier(normalizedQueryText)
    ? normalizedQueryText.toLowerCase()
    : undefined;
  // Carry the same result into the legacy path if the backend omits suggestions.
  const profileLookup =
    !exactBundleKey && looksLikeProfileIdentifier(normalizedProfileQueryText)
      ? lookupSearchProfile(normalizedProfileQueryText, cacheClass)
      : undefined;
  const [bundleResult, directProfileResult] = await Promise.allSettled([
    fetchSearch(
      {
        q: normalizedQueryText,
        limit: query.limit,
        include: "suggest",
        ...carriedFilters(query),
      },
      cacheClass
    ),
    profileLookup ?? Promise.resolve(null),
  ]);

  if (bundleResult.status === "fulfilled" && hasSuggestBundle(bundleResult.value)) {
    return mergeAllTabResults({
      query,
      searchResult: bundleResult,
      directProfileResult,
      exactBundleKey,
    });
  }

  // A timed-out bundle must not fan out into four more calls; that doubles the wait.
  if (
    bundleResult.status === "rejected" &&
    (isApiTimeoutError(bundleResult.reason) ||
      (isApiError(bundleResult.reason) && ![404, 405, 501].includes(bundleResult.reason.status)))
  ) {
    return mergeAllTabResults({
      query,
      searchResult: bundleResult,
      directProfileResult,
    });
  }

  // Fallback for older backends that ignore include=suggest.
  return searchAllTabLegacy(
    query,
    normalizedQueryText,
    normalizedProfileQueryText,
    cacheClass,
    bundleResult,
    profileLookup
  );
}
