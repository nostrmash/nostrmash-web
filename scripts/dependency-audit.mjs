#!/usr/bin/env node
/**
 * Print every pnpm audit advisory and fail on anything that is not an
 * explicit, reviewed exception. Exceptions live in
 * security/accepted-advisories.json. Vite and production findings fail the gate.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const allowlistPath = new URL("../security/accepted-advisories.json", import.meta.url);
const allowlist = JSON.parse(readFileSync(allowlistPath, "utf8"));
const accepted = new Map((allowlist.advisories ?? []).map((entry) => [entry.id, entry]));
const today = new Date().toISOString().slice(0, 10);

const advisories = audit([]);
const production = new Set(audit(["--prod"]).map(ghsaId));
const seen = new Set();
const unexpected = [];

if (advisories.length === 0) {
  console.log("pnpm audit: no known vulnerabilities in the full or production dependency graphs.");
} else {
  console.log(`pnpm audit: ${advisories.length} advisories.`);
}

for (const advisory of advisories) {
  const id = ghsaId(advisory);
  const paths = [...new Set((advisory.findings ?? []).flatMap((finding) => finding.paths ?? []))];
  seen.add(id);
  const entry = accepted.get(id);
  const blocked =
    production.has(id) ||
    advisory.module_name === "vite" ||
    paths.some((path) => path.endsWith(">vite") || path.includes(">vite>"));
  const validException =
    !blocked &&
    entry?.package === advisory.module_name &&
    entry.exposure === "development-only" &&
    typeof entry.reason === "string" &&
    entry.reason.trim() !== "" &&
    isFutureDate(entry.expiresOn);
  const status = validException ? `accepted until ${entry.expiresOn}` : "FAIL";
  const exposure = production.has(id) ? "production dependency graph" : "full dependency graph";
  console.log(
    `\n[${status}] ${advisory.severity} ${advisory.module_name} ${id} (${exposure})\n  ${advisory.title}\n  ${advisory.url}\n  ${paths.join("\n  ") || "(no path)"}`
  );
  if (!validException) unexpected.push(id || advisory.module_name);
}

for (const id of production) {
  if (!seen.has(id)) unexpected.push(`${id} reported only in the production audit`);
}
const stale = [...accepted.keys()].filter((id) => !seen.has(id));
if (stale.length > 0) {
  console.error(`\nStale audit exceptions (no longer reported): ${stale.join(", ")}`);
}

if (unexpected.length > 0 || stale.length > 0) {
  console.error(
    `\nDependency audit failed. Review the failing or stale dispositions. ${unexpected.join(", ")}`
  );
  process.exit(1);
}

function audit(flags) {
  const result = spawnSync("pnpm", ["audit", "--json", ...flags], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const scope = flags.length ? "production" : "full";
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`pnpm audit (${scope}) terminated by ${result.signal}`);

  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    if (result.status === 0 && /^no known vulnerabilities\.?$/i.test(result.stdout?.trim()))
      return [];
  }

  if (
    data?.metadata?.vulnerabilities &&
    data.advisories &&
    typeof data.advisories === "object" &&
    !data.error
  ) {
    const findings = Object.values(data.advisories);
    if (result.status === 0 || (result.status === 1 && findings.length)) return findings;
  }

  console.error(result.stdout, result.stderr);
  throw new Error(`pnpm audit (${scope}) did not return a usable report (exit ${result.status})`);
}

function isFutureDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value <= today)
    return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function ghsaId(advisory) {
  const match = String(advisory.url ?? "").match(/GHSA-[0-9a-z-]+/i);
  return match ? match[0] : String(advisory.id ?? advisory.title);
}
