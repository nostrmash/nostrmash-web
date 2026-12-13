// Run only against an isolated loopback fixture. Wall time includes consuming the response body.
import { performance } from "node:perf_hooks";
const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw new Error("Supply a local frontend port");
const base = "http://127.0.0.1:" + port;
const api = "http://127.0.0.1:18885";
const workloads = [
  ["home", () => "/?window=24h"],
  ["home-language", () => "/?lang=de&window=24h"],
  ["ranking", () => "/trending/notes?window=7d"],
  ["profile", () => "/profiles/" + "b".repeat(64)],
  ["profile-notes", () => "/profiles/" + "b".repeat(64) + "?tab=notes"],
  ["thread", () => "/notes/" + "a".repeat(64)],
  ["distinct-notes", (i) => "/notes/" + (i + 128).toString(16).padStart(64, "0")],
  ["hashtag", () => "/hashtags/nostr/notes"],
  ["search", () => "/search?q=bitcoin"],
  ["media-ranking", () => "/trending/pictures"],
  ["distinct-profiles", (i) => "/profiles/" + (i + 32).toString(16).padStart(64, "0")],
  ["avatar-failure", () => "/img?w=96&src=https%3A%2F%2Fmedia.invalid%2Fa.png"],
  ["video-failure", () => "/video-frame?src=https%3A%2F%2Fmedia.invalid%2Fa.mp4"],
];
const stats = async () => {
  const r = await fetch(api + "/__benchmark/count");
  if (!r.ok) throw new Error("Start the opt-in benchmark fixture");
  return r.json();
};
async function request(path) {
  const start = performance.now();
  const r = await fetch(base + path, { redirect: "manual", signal: AbortSignal.timeout(20000) });
  const headersMs = performance.now() - start;
  const body = await r.arrayBuffer();
  return { ms: performance.now() - start, headersMs, size: body.byteLength, status: r.status };
}
const percentile = (rows, key, p) =>
  Number(
    rows
      .map((r) => r[key])
      .sort((a, b) => a - b)
      [Math.ceil(rows.length * p) - 1].toFixed(1)
  );
for (const [name, path] of workloads) {
  const calls = await stats();
  const first = await request(path(0));
  const warm = await stats();
  let rows = [];
  const start = performance.now();
  for (let i = 0; i < 5; i++)
    rows.push(
      ...(await Promise.all(Array.from({ length: 4 }, (_, j) => request(path(1 + i * 4 + j)))))
    );
  const elapsed = performance.now() - start;
  const end = await stats();
  if (process.env.BENCHMARK_ASSERT_BUDGET === "1") {
    const budget = { "distinct-profiles": 5, "distinct-notes": 11 }[name];
    if (
      budget !== undefined &&
      (warm.calls - calls.calls > budget || end.calls - warm.calls > rows.length * budget)
    )
      throw new Error(`Exceeded the ${name} fixture API budget (${budget} calls per render)`);
  }
  const statuses = Object.fromEntries(
    [...new Set(rows.map((r) => r.status))].map((s) => [
      s,
      rows.filter((r) => r.status === s).length,
    ])
  );
  console.log(
    JSON.stringify({
      name,
      firstStatus: first.status,
      firstMs: Math.round(first.ms),
      firstCalls: warm.calls - calls.calls,
      firstRoutes: Object.fromEntries(
        Object.entries(warm.routes).flatMap(([route, count]) => {
          const newCalls = count - (calls.routes[route] ?? 0);
          return newCalls ? [[route, newCalls]] : [];
        })
      ),
      n: rows.length,
      statuses,
      calls: end.calls - warm.calls,
      p50: percentile(rows, "ms", 0.5),
      p95: percentile(rows, "ms", 0.95),
      p99: percentile(rows, "ms", 0.99),
      ttfbP50: percentile(rows, "headersMs", 0.5),
      bytesP50: percentile(rows, "size", 0.5),
      rps: +((rows.length * 1000) / elapsed).toFixed(1),
    })
  );
  if (
    !name.includes("failure") &&
    name !== "distinct-profiles" &&
    (first.status !== 200 || rows.some((r) => r.status !== 200 || r.size < 1000))
  )
    throw new Error("Invalid page fixture: " + name);
}
