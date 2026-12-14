import { createHash } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

// A direct-mapped cache bounds persistent storage even after frequent restarts.
// Each collision can evict an older value. Verify the full key on every read.
const dir = "/app/state";
function slot(key: string) {
  return join(dir, String(createHash("sha256").update(key).digest()[0]! % 128));
}
export const standaloneLkg = {
  async get(key: string) {
    try {
      const row = JSON.parse(await readFile(slot(key), "utf8"));
      return row.key === key ? { json: async () => row.entry } : null;
    } catch {
      return null;
    }
  },
  async put(key: string, value: string) {
    const file = slot(key);
    // One writer per slot. A stopped process can leave at most one temporary file per slot.
    // Atomic rename keeps readers on the previous complete value until publication.
    const temp = file + ".next";
    if (busy.has(file)) throw new Error("Cache slot busy");
    busy.add(file);
    try {
      await writeFile(temp, JSON.stringify({ key, entry: JSON.parse(value) }), { mode: 0o600 });
      await rename(temp, file);
    } finally {
      await unlink(temp).catch(() => undefined);
      busy.delete(file);
    }
  },
};
const busy = new Set<string>();
