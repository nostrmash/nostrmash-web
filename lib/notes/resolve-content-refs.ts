import { getEventsBatch } from "@/lib/api/endpoints/notes";
import { getProfilesBatch } from "@/lib/api/endpoints/profiles";
import type { NoteContentResolution } from "@/components/explorer/note-content";
import {
  collectHandleSupportReferences,
  collectTokenReferences,
  tokenizeNoteContent,
} from "@/lib/notes/tokenize";
import { isRepostEvent, parseRepostTarget } from "@/lib/notes/repost";
import type { EventRecord, Profile } from "@/lib/types/api";

export type ContentRefInput = string | { content?: unknown; tags?: unknown; kind?: unknown };

function asContentInput(input: ContentRefInput): {
  content: string;
  tags?: unknown;
  repostTargetId?: string;
  repostTargetPubkey?: string;
} {
  if (typeof input === "string") return { content: input };
  if (isRepostEvent(input as EventRecord)) {
    // Repost content is the embedded event JSON, not prose: resolve the target
    // (and its author) instead of tokenizing the payload.
    const target = parseRepostTarget(input as EventRecord);
    return {
      content: "",
      tags: input.tags,
      repostTargetId: target.embedded ? undefined : target.targetId,
      repostTargetPubkey: target.targetPubkey,
    };
  }
  return {
    content: typeof input.content === "string" ? input.content : "",
    tags: input.tags,
  };
}

export function collectContentReferences(inputs: ContentRefInput[]): {
  pubkeys: string[];
  eventIds: string[];
} {
  const pubkeys = new Set<string>();
  const eventIds = new Set<string>();

  for (const input of inputs) {
    const { content, tags, repostTargetId, repostTargetPubkey } = asContentInput(input);
    if (repostTargetId) eventIds.add(repostTargetId);
    if (repostTargetPubkey) pubkeys.add(repostTargetPubkey);
    // A reference must start with a NIP-19 prefix, a NIP-08 tag index,
    // or a handle. Plain prose, hashtags and ordinary links need no lookup.
    if (!/(?:n(?:pub|profile|ote|event|addr)1|#\[|@)/i.test(content)) continue;
    const tokens = tokenizeNoteContent(content, { tags });
    const refs = collectTokenReferences(tokens);
    refs.pubkeys.forEach((pubkey) => pubkeys.add(pubkey));
    refs.eventIds.forEach((eventId) => eventIds.add(eventId));
    if (tokens.some((token) => token.type === "handle")) {
      const extras = collectHandleSupportReferences(tags);
      extras.pubkeys.forEach((pubkey) => pubkeys.add(pubkey));
      extras.eventIds.forEach((eventId) => eventIds.add(eventId));
    }
  }

  return { pubkeys: [...pubkeys], eventIds: [...eventIds] };
}

// Only complete event payloads can replace the batch response used for quote cards.
export function isReusableEvent(event: ContentRefInput | undefined): event is EventRecord {
  if (!event || typeof event === "string" || !("id" in event)) return false;
  const note = event as EventRecord;
  return (
    typeof note.id === "string" &&
    note.id.length > 0 &&
    typeof note.pubkey === "string" &&
    note.pubkey.length > 0 &&
    typeof note.content === "string" &&
    Number.isFinite(note.kind) &&
    Number.isFinite(note.created_at) &&
    Array.isArray(note.tags)
  );
}

export async function resolveContentReferences(
  inputs: ContentRefInput[],
  options?: { maxPubkeys?: number; maxEvents?: number; known?: NoteContentResolution }
): Promise<NoteContentResolution> {
  const refs = collectContentReferences(inputs);
  const maxPubkeys = options?.maxPubkeys ?? 40;
  const maxEvents = options?.maxEvents ?? 20;

  const pubkeys = refs.pubkeys
    .filter((key) => !options?.known?.profilesByPubkey?.[key])
    .slice(0, maxPubkeys);
  const eventsById: Record<string, EventRecord | undefined> = { ...options?.known?.eventsById };
  if (refs.eventIds.length) {
    const referenced = new Set(refs.eventIds);
    for (const event of inputs) {
      if (!isReusableEvent(event)) continue;
      const id = event.id.toLowerCase();
      if (referenced.has(id)) eventsById[id] ??= event;
    }
  }
  const eventIds = refs.eventIds.filter((id) => !eventsById[id]).slice(0, maxEvents);
  const [profiles, eventsResult] = await Promise.all([
    pubkeys.length > 0
      ? getProfilesBatch(pubkeys, "shortTtl").catch(() => [] as Profile[])
      : Promise.resolve([] as Profile[]),
    eventIds.length > 0
      ? getEventsBatch(eventIds, "shortTtl").catch(() => ({
          events: [] as EventRecord[],
          missing: [] as string[],
        }))
      : Promise.resolve({ events: [] as EventRecord[], missing: [] as string[] }),
  ]);

  const profilesByPubkey: Record<string, Profile | undefined> = {
    ...options?.known?.profilesByPubkey,
  };
  for (const profile of profiles) {
    if (typeof profile.pubkey === "string" && profile.pubkey) {
      profilesByPubkey[profile.pubkey.toLowerCase()] = profile;
    }
  }

  for (const event of eventsResult.events) {
    const id =
      (typeof event.id === "string" && event.id) ||
      (typeof event.event_id === "string" && event.event_id) ||
      "";
    if (id) eventsById[id.toLowerCase()] = event;
  }

  return { profilesByPubkey, eventsById };
}
