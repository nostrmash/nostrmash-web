import { withSearchEngagementCounts } from "@/lib/api/endpoints/search/engagement";
import { isHiddenNoteKind } from "@/lib/api/normalize";
import { NotesList } from "@/components/data/renderers";
import type { EventRecord, Profile } from "@/lib/types/api";

/** Search rows: two lines, the shared post stats, no link cards, query terms marked. */
export async function SearchHitList({
  notes,
  authorsByPubkey,
  highlightTerms,
}: {
  notes: EventRecord[];
  authorsByPubkey?: Record<string, Profile>;
  highlightTerms?: string[];
}) {
  const visibleNotes = await withSearchEngagementCounts(
    notes.filter((note) => !isHiddenNoteKind(note)),
    "requestTime"
  );
  return (
    <NotesList
      notes={visibleNotes}
      authorsByPubkey={authorsByPubkey}
      compactMedia
      suppressEmbeds
      showUtilityLinks={false}
      highlightTerms={highlightTerms}
    />
  );
}
