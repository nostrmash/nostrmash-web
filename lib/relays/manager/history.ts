import { z } from "zod";

import { pubkeySchema, type SignedEvent } from "@/lib/api/schemas/relay-manager";
import type { ReceiptSource } from "./apply";
import type { DraftRole } from "./draft";
import { secureSocketUrl } from "./identity";
import { roleRelaysFromTags } from "./presentation";
import { publicationOutcomes, wasTransmitted } from "./protocol";

const historyKey = (pubkey: string) => `nostrmash:relay-publication:${pubkey}`;
const changed = "nostrmash-relay-publication";
const publicSocket = z
  .string()
  .max(2048)
  .refine((value) => Boolean(secureSocketUrl(value)));
const previousSchema = z.object({
  id: pubkeySchema,
  created_at: z.number().int().positive(),
  relays: z.partialRecord(
    z.enum(["public_inbox", "public_outbox", "dm_inbox", "search"]),
    z.array(publicSocket).max(32)
  ),
});

export function previousMemberships(event: SignedEvent) {
  const roles: DraftRole[] =
    event.kind === 10002
      ? ["public_inbox", "public_outbox"]
      : event.kind === 10050
        ? ["dm_inbox"]
        : event.kind === 10007
          ? ["search"]
          : [];
  if (!roles.length) return;
  const relays = Object.fromEntries(
    roles.map((role) => [role, roleRelaysFromTags(role, event.kind, event.tags)])
  );
  const result = previousSchema.safeParse({ id: event.id, created_at: event.created_at, relays });
  if (result.success) return result.data;
}

const entrySchema = z.object({
  id: pubkeySchema,
  kind: z.number().int().min(0).max(65535),
  created_at: z.number().int().positive(),
  operation: z.enum(["replacement", "creation", "recreation"]),
  receipts: z
    .array(
      z.object({
        url: publicSocket,
        outcome: z.enum(publicationOutcomes),
        transmitted: z.boolean().optional(),
        reason: z.string().max(256).optional(),
      })
    )
    .max(8),
  exactRelays: z.array(publicSocket).max(8).optional(),
  verification: z.enum(["verified", "conflict", "incomplete"]).optional(),
  previous: previousSchema.optional(),
  sampled: z
    .object({
      at: z.number().int().positive(),
      relays: z
        .array(
          z.object({
            relay_url: publicSocket,
            retrieved: z.boolean(),
            latest_agrees: z.boolean(),
            latest_id: pubkeySchema.optional(),
            outcome: z.string().max(80),
          })
        )
        .max(8),
    })
    .optional(),
});
export type HistoryEntry = z.infer<typeof entrySchema>;

export function readHistory(pubkey: string) {
  try {
    return localStorage.getItem(historyKey(pubkey)) ?? "";
  } catch {
    return "";
  }
}

export function parseHistory(raw: string): HistoryEntry[] {
  try {
    const records: unknown = JSON.parse(raw);
    if (Array.isArray(records))
      return records.slice(0, 24).flatMap((record) => {
        const result = entrySchema.safeParse(record);
        return result.success ? [result.data] : [];
      });
  } catch {
    // Invalid local metadata is ignored.
  }
  return [];
}

export function receiptSources(pubkey: string): ReceiptSource[] {
  const latest = new Map<number, ReceiptSource>();
  const entries = parseHistory(readHistory(pubkey)).sort(
    (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id)
  );
  for (const entry of entries) {
    if (latest.has(entry.kind)) continue;
    const relays = [
      ...new Set([
        ...(entry.exactRelays ?? []),
        ...entry.receipts
          .filter(
            (receipt) =>
              receipt.outcome === "accepted" ||
              (wasTransmitted(receipt) && ["unknown", "timeout"].includes(receipt.outcome))
          )
          .map(({ url }) => url),
      ]),
    ];
    if (relays.length)
      latest.set(entry.kind, {
        id: entry.id,
        kind: entry.kind,
        createdAt: entry.created_at,
        relays,
      });
  }
  return [...latest.values()];
}

function updateHistory(pubkey: string, entries: HistoryEntry[]) {
  try {
    if (entries.length) localStorage.setItem(historyKey(pubkey), JSON.stringify(entries));
    else localStorage.removeItem(historyKey(pubkey));
    window.dispatchEvent(new Event(changed));
  } catch {
    // In-memory publication remains available when storage is disabled.
  }
}

export function storeReceipt(pubkey: string, receipt: HistoryEntry) {
  const validated = entrySchema.safeParse(receipt);
  if (!validated.success) return;
  const previous = parseHistory(readHistory(pubkey)).filter(({ id }) => id !== receipt.id);
  updateHistory(pubkey, [validated.data, ...previous].slice(0, 24));
}

export function clearHistory(pubkey: string) {
  updateHistory(pubkey, []);
}

export function subscribeHistory(listener: () => void) {
  window.addEventListener(changed, listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener("storage", listener);
  };
}
