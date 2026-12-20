#!/usr/bin/env node
// Regenerates OpenAPI types from a pinned NostrMash backend revision.
// Sources: --source file, --artifact directory or tarball, or the immutable
// GitHub blob at the pinned revision. A sibling checkout is optional.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const pin = JSON.parse(readFileSync(join(root, "lib/types/generated/openapi-source.json"), "utf8"));
const destination = join(root, "lib/types/generated/api.d.ts");
const checkOnly = process.argv.includes("--check");
const sourceFlag = flagValue("--source");
const artifactFlag = flagValue("--artifact");

if (sourceFlag === "") throw new Error("--source requires a file path");
if (artifactFlag === "") throw new Error("--artifact requires a directory or tarball path");

const work = mkdtempSync(join(tmpdir(), "nostrmash-openapi-"));
try {
  const spec = await loadPinnedSpec();
  const digest = createHash("sha256").update(spec).digest("hex");
  if (digest !== pin.sha256) {
    throw new Error(
      `Pinned OpenAPI digest mismatch for ${pin.repository}@${pin.revision}: expected ${pin.sha256}, got ${digest}`
    );
  }

  const source = join(work, "openapi.yaml");
  const generated = join(work, "api.d.ts");
  writeFileSync(source, spec);
  execFileSync("pnpm", ["exec", "openapi-typescript", source, "-o", generated], {
    cwd: root,
    stdio: "inherit",
  });

  const output = readFileSync(generated);
  if (checkOnly) {
    const committed = readFileSync(destination);
    if (!committed.equals(output)) {
      throw new Error(
        "Committed OpenAPI types differ from the pinned contract. Run pnpm generate:api-types."
      );
    }
    console.log(`OpenAPI types match ${pin.repository}@${pin.revision} (${pin.sha256})`);
  } else {
    writeFileSync(destination, output);
    console.log(`Generated lib/types/generated/api.d.ts from ${pin.repository}@${pin.revision}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

function flagValue(name) {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  return process.argv[index + 1] ?? "";
}

async function loadPinnedSpec() {
  if (sourceFlag) return readFileSync(resolve(sourceFlag));
  if (artifactFlag) return readArtifact(resolve(artifactFlag));

  const backend = process.env.NOSTRMASH_BACKEND_DIR;
  if (backend) {
    try {
      return execFileSync("git", ["-C", backend, "show", `${pin.revision}:${pin.path}`]);
    } catch {
      // Fall through to the immutable GitHub blob. The working tree is never used.
    }
  }

  const url = `https://raw.githubusercontent.com/${pin.repository}/${pin.revision}/${pin.path}`;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!response.ok) {
        throw new Error(`OpenAPI download failed: HTTP ${response.status} from ${url}`);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 500));
    }
  }
  throw lastError;
}

function readArtifact(path) {
  if (existsSync(join(path, "openapi.yaml"))) {
    return readVerifiedArtifactDir(path);
  }
  if (existsSync(join(path, pin.artifactSourceSha, "openapi.yaml"))) {
    return readVerifiedArtifactDir(join(path, pin.artifactSourceSha));
  }
  if (path.endsWith(".tar.gz") || path.endsWith(".tgz")) {
    const extracted = join(work, "artifact");
    mkdirSync(extracted, { recursive: true });
    execFileSync("tar", ["-xzf", path, "-C", extracted]);
    const nested = join(extracted, pin.artifactSourceSha);
    return readVerifiedArtifactDir(existsSync(join(nested, "openapi.yaml")) ? nested : extracted);
  }
  throw new Error(`Could not find openapi.yaml in artifact ${path}`);
}

function readVerifiedArtifactDir(dir) {
  const specPath = join(dir, "openapi.yaml");
  const manifestPath = join(dir, "manifest.json");
  const spec = readFileSync(specPath);
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    const expected = manifest.files?.["openapi.yaml"];
    const digest = createHash("sha256").update(spec).digest("hex");
    if (expected && expected !== digest) {
      throw new Error(`Artifact manifest digest mismatch: expected ${expected}, got ${digest}`);
    }
  }
  return spec;
}
