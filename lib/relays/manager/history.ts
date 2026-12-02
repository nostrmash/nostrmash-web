import { z } from "zod";

import { pubkeySchema } from "@/lib/api/schemas/relay-manager";
import { secureSocketUrl } from "./identity";
import { publicationOutcomes } from "./protocol";

const historyKey = (pubkey: string) => `nostrmash:relay-publication:${pubkey}`;
const changed = "nostrmash-relay-publication";
const entrySchema = z.object({
  id: pubkeySchema,
  kind: z.number().int().min(0).max(65535),
  created_at: z.number().int().positive(),
  operation: z.enum(["replacement", "creation", "recreation"]),
  receipts: z
    .array(
      z.object({
        url: z.string().refine((value) => Boolean(secureSocketUrl(value))),
        outcome: z.enum(publicationOutcomes),
        transmitted: z.boolean().optional(),
        reason: z.string().max(256).optional(),
      })
    )
    .max(8),
  exactRelays: z
    .array(z.string().refine((value) => Boolean(secureSocketUrl(value))))
    .max(8)
    .optional(),
  verification: z.enum(["verified", "conflict", "incomplete"]).optional(),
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
