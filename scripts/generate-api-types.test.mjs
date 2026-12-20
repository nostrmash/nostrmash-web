import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("generate-api-types", () => {
  it("rejects a local OpenAPI source whose digest does not match the pin", () => {
    const dir = mkdtempSync(join(tmpdir(), "openapi-mismatch-"));
    const source = join(dir, "openapi.yaml");
    writeFileSync(
      source,
      "openapi: 3.0.0\ninfo:\n  title: mismatch\n  version: 0.0.0\npaths: {}\n"
    );

    const result = spawnSync(
      process.execPath,
      ["scripts/generate-api-types.mjs", "--source", source, "--check"],
      { encoding: "utf8" }
    );

    expect(result.status).not.toBe(0);
    expect(`${result.stderr}${result.stdout}`).toContain("Pinned OpenAPI digest mismatch");
  });
});
