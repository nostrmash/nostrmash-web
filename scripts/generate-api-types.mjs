#!/usr/bin/env node
// Regenerates OpenAPI types from a pinned NostrMash backend revision.
// The sibling checkout may be on another branch; this reads the pinned blob.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pin = JSON.parse(readFileSync("lib/types/generated/openapi-source.json", "utf8"));
const backend = process.env.NOSTRMASH_BACKEND_DIR || "../nostrmash";
const revision = process.env.NOSTRMASH_OPENAPI_REV || pin.revision;

let yaml;
try {
  yaml = execFileSync("git", ["-C", backend, "show", `${revision}:${pin.path}`]);
} catch (error) {
  console.error(
    `Could not read ${pin.path} at ${revision} from ${backend}. Check out nostrmash/nostrmash beside this repository.`
  );
  throw error;
}

const digest = createHash("sha256").update(yaml).digest("hex");
if (revision === pin.revision && digest !== pin.sha256) {
  throw new Error(
    `Pinned OpenAPI digest mismatch for ${revision}: expected ${pin.sha256}, got ${digest}`
  );
}

const dir = mkdtempSync(join(tmpdir(), "nostrmash-openapi-"));
const source = join(dir, "openapi.yaml");
writeFileSync(source, yaml);
execFileSync("pnpm", ["exec", "openapi-typescript", source, "-o", "lib/types/generated/api.d.ts"], {
  stdio: "inherit",
});
console.log(`Generated lib/types/generated/api.d.ts from ${pin.repository}@${revision}`);
