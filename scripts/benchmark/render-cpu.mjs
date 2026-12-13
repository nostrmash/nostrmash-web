import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 1023 && port < 65536, "Supply a loopback frontend port");
const base = `http://127.0.0.1:${port}`;
const repetitions = Number(process.env.BENCHMARK_CPU_REPETITIONS ?? 2);
assert(Number.isInteger(repetitions) && repetitions > 0 && repetitions <= 5);
const hex = (n) => n.toString(16).padStart(64, "0");

async function fixtureCalls() {
  const response = await fetch("http://127.0.0.1:18885/__benchmark/count");
  assert(response.ok);
  return (await response.json()).calls;
}

async function render(path, headers) {
  const start = performance.now();
  const response = await fetch(base + path, { headers, signal: AbortSignal.timeout(20000) });
  const ttfb = performance.now() - start;
  const body = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body,
    bytes: Buffer.byteLength(body),
    ms: performance.now() - start,
    ttfb,
  };
}

function at(rows, key, percentile) {
  const values = rows.map((row) => row[key]).sort((a, b) => a - b);
  return +values[Math.ceil(values.length * percentile) - 1].toFixed(1);
}

// Every round uses a fresh ID or search term, including across worker colds.
for (let round = 0; round < repetitions; round++) {
  const paths = Array.from({ length: 100 }, (_, i) => {
    const surface = (i * 37) % 100;
    const key = 8192 + round * 100 + i;
    if (surface < 59) return `/profiles/${hex(key)}`;
    if (surface < 74) return `/notes/${hex(key)}`;
    if (surface < 92) return `/search?q=fixture%20query%20${key}`;
    return `/hashtags/fixture-${key}/notes`;
  });
  const calls = await fixtureCalls();
  const begin = performance.now();
  const rows = [];
  for (let i = 0; i < paths.length; i += 4) {
    rows.push(...(await Promise.all(paths.slice(i, i + 4).map((path) => render(path)))));
  }
  const wall = performance.now() - begin;
  assert(rows.every((row) => row.status === 200 && row.body.includes("<main")));
  const outgoing = (await fixtureCalls()) - calls;
  assert(outgoing <= 600, `Distinct fixture exceeded its transport budget: ${outgoing}`);
  console.log(
    JSON.stringify({
      workload: "distinct HTML",
      round: round + 1,
      n: rows.length,
      calls: outgoing,
      p50: at(rows, "ms", 0.5),
      p95: at(rows, "ms", 0.95),
      p99: at(rows, "ms", 0.99),
      ttfbP50: at(rows, "ttfb", 0.5),
      bytesP50: at(rows, "bytes", 0.5),
      rps: +(100_000 / wall).toFixed(1),
    })
  );
}

const profilePath = `/profiles/${"b".repeat(64)}`;
const profile = await render(profilePath);
const repeat = await render(profilePath);
const nonce = (row) =>
  /'nonce-([^']+)'/.exec(row.headers.get("content-security-policy") ?? "")?.[1];
assert(nonce(profile) && nonce(repeat) && nonce(profile) !== nonce(repeat));
assert(profile.body.includes(nonce(profile)) && repeat.body.includes(nonce(repeat)));
assert(profile.headers.get("cache-control")?.includes("no-store"));
const flight = await render(profilePath, { rsc: "1" });
assert.equal(flight.status, 200);
assert.match(flight.headers.get("content-type") ?? "", /^text\/x-component/);
const malformedCalls = await fixtureCalls();
assert.equal((await render("/profiles/invalid-id")).status, 404);
assert.equal((await render("/search?q=one&q=two")).status, 400);
assert.equal(await fixtureCalls(), malformedCalls);
assert.equal((await render(`/profiles/${"d".repeat(64)}`)).status, 404);
const beforeBusy = await fixtureCalls();
const busy = await render("/search?q=fixture-index-busy");
assert.match(busy.body, /Search failed|Search is taking a break|couldn.t load|could not load/i);
assert.equal((await fixtureCalls()) - beforeBusy, 1);
console.log(
  JSON.stringify({
    workload: "correctness",
    repeatStatus: repeat.status,
    rscStatus: flight.status,
    overloadStatus: busy.status,
  })
);
