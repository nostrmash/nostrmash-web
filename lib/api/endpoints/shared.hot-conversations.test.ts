import { describe, expect, it } from "vitest";

import {
  applyConversationReplyWindow,
  normalizeHotConversationNotes,
} from "@/lib/api/endpoints/shared";

describe("normalizeHotConversationNotes", () => {
  const rootId = "1b".repeat(32);

  it("lifts conversation engagement fields onto normalized notes", () => {
    const notes = normalizeHotConversationNotes([
      {
        root_event_id: rootId,
        author_pubkey: "a".repeat(64),
        content: "hot thread root",
        reply_count: 42,
        repost_count: 7,
        reaction_count: 15,
        zap_count: 3,
        zap_msats: 21000,
        participant_count: 12,
        velocity_score: 42.5,
      },
    ]);

    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      id: rootId,
      pubkey: "a".repeat(64),
      content: "hot thread root",
      reply_count: 42,
      repost_count: 7,
      reaction_count: 15,
      zap_count: 3,
      zap_msats: 21000,
    });
  });

  it("keeps conversation-level engagement when nested note omits counts", () => {
    const notes = normalizeHotConversationNotes([
      {
        root_event_id: rootId,
        reply_count: 10,
        repost_count: 2,
        reaction_count: 4,
        zap_count: 1,
        note: {
          id: rootId,
          pubkey: "b".repeat(64),
          content: "nested note body",
        },
      },
    ]);

    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      id: rootId,
      pubkey: "b".repeat(64),
      reply_count: 10,
      repost_count: 2,
      reaction_count: 4,
      zap_count: 1,
    });
  });

  it("uses replies_30d for the selected range", () => {
    const notes = applyConversationReplyWindow(
      normalizeHotConversationNotes([
        {
          root_event_id: rootId,
          author_pubkey: "a".repeat(64),
          content: "month thread",
          reply_count: 3,
          activity: { replies_24h: 3, replies_7d: 11, replies_30d: 40 },
        },
      ]),
      "30d"
    );

    expect(notes[0]?.reply_count).toBe(40);
  });
});
