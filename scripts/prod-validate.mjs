#!/usr/bin/env node
/**
 * Post-deploy smoke checks against the live site.
 * Usage: node scripts/prod-validate.mjs [baseUrl] [--relay-posts-only | --relay-flow-only] [--require-relay-manager-v2]
 *
 * Include the edge and upstream correlation IDs when reporting failures.
 */
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { probeNetwork } from "./probe-network.mjs";
import { validateRobots, validateSitemap, validateTrendingNotes } from "./public-edge-content.mjs";
import { confirmEdgeReport, publicReadChecks } from "./public-edge-evidence.mjs";

const args = process.argv.slice(2);
const relayPostsOnly = args.includes("--relay-posts-only");
const relayFlowOnly = args.includes("--relay-flow-only");
const requireRelayManagerV2 = relayFlowOnly || args.includes("--require-relay-manager-v2");
const relayAccount = "79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const baseUrl = (
  args.find((arg) => !arg.startsWith("--")) ||
  process.env.PROD_VALIDATE_BASE_URL ||
  "https://nostrmash.com"
).replace(/\/$/, "");

const MAX_ATTEMPTS = relayFlowOnly ? 1 : 5;
const RETRYABLE = new Set([429, 502, 503, 504]);

const corroborate = args.includes("--corroborate");
const confirm = args.includes("--confirm");
const required = relayPostsOnly || relayFlowOnly ? [] : Object.values(publicReadChecks);
let primary;
if (confirm && process.env.PRIMARY_EDGE_REPORT) {
  try {
    primary = JSON.parse(process.env.PRIMARY_EDGE_REPORT);
  } catch {
    console.error("MONITOR MISSING: cannot read the primary report.");
    process.exit(4);
  }
}
const observed = Object.create(null);

class EdgeChallenge extends Error {}
class NetworkError extends Error {}

const publicHeaders = {
  Accept: "*/*",
  "User-Agent": "Mozilla/5.0 (compatible; NostrMash-ProdValidate/1.0; +https://nostrmash.com)",
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, init = {}) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const response = await fetch(url, {
      ...init,
      headers: { ...publicHeaders, ...(init.headers ?? {}) },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    }).catch((error) => {
      const code = error.cause?.code ?? error.name;
      throw new NetworkError(`${code} at ${new URL(url).pathname}: ${error.message}`);
    });
    if (response.headers.get("cf-mitigated") === "challenge") {
      const ray = response.headers.get("cf-ray") || "unavailable";
      await response.body?.cancel().catch(() => undefined);
      throw new EdgeChallenge(`HTTP ${response.status} at ${new URL(url).pathname}, Ray ${ray}`);
    }
    if (response.ok || !RETRYABLE.has(response.status) || attempt === MAX_ATTEMPTS) {
      return response;
    }
    const retryAfter = response.headers.get("retry-after");
    const until =
      retryAfter && /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1_000
        : retryAfter
          ? Date.parse(retryAfter) - Date.now()
          : 0;
    if (until > 5_000) return response;
    await response.body?.cancel().catch(() => undefined);
    await sleep(Math.max(400 * 2 ** (attempt - 1), Number.isFinite(until) ? until : 0));
  }
}

async function check(name, fn) {
  const first = primary?.observed?.[name];
  if (confirm && !required.includes(name) && (!first || first === "pass")) return;
  const started = performance.now();
  const elapsed = () => `${Math.round(performance.now() - started)}ms`;
  try {
    await fn();
    observed[name] = "pass";
    console.log(`PASS  ${name} (${elapsed()})`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof EdgeChallenge) {
      observed[name] = "challenge";
      console.warn(`EDGE CHALLENGE  ${name} (${elapsed()}): ${message}`);
      return;
    }
    if (error instanceof NetworkError) {
      observed[name] = "network";
      console.warn(`NETWORK INCONCLUSIVE  ${name} (${elapsed()}): ${message}`);
      return;
    }
    observed[name] = "failure";
    console.error(`FAIL  ${name} (${elapsed()}): ${message}`);
  }
}

/** Summarize a failed response so CI logs show *why* (edge vs app, ray id). */
async function describeFailure(response) {
  const headers = ["cf-ray", "cf-mitigated", "x-relay-upstream-ray", "server", "content-type"]
    .map((name) => {
      const value = response.headers.get(name);
      return value ? `${name}=${value}` : null;
    })
    .filter(Boolean)
    .join(" ");
  let body = "";
  try {
    body = (await response.text()).replace(/\s+/g, " ").slice(0, 200);
  } catch {
    // ignore unreadable bodies
  }
  return `HTTP ${response.status} [${headers}] body: ${body}`;
}

function mediaType(response) {
  return (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
}

async function readBody(response, method) {
  try {
    return await response[method]();
  } catch (error) {
    if (error instanceof SyntaxError) throw error;
    throw new NetworkError(`Could not read the response body: ${error.message}`);
  }
}

async function fetchText(path, ...expectedTypes) {
  const response = await fetchWithRetry(`${baseUrl}${path}`);
  if (response.status !== 200) {
    throw new Error(await describeFailure(response));
  }
  const contentType = mediaType(response);
  if (expectedTypes.length && !expectedTypes.includes(contentType)) {
    throw new Error(`expected ${expectedTypes.join(" or ")}, got ${contentType}`);
  }
  return { text: await readBody(response, "text"), contentType };
}

const checkSite = relayPostsOnly || relayFlowOnly ? async () => {} : check;

await checkSite(publicReadChecks.robots, async () => {
  const { text } = await fetchText("/robots.txt", "text/plain");
  validateRobots(text, baseUrl);
});

await checkSite(publicReadChecks.sitemap, async () => {
  const { text } = await fetchText("/sitemap.xml", "application/xml", "text/xml");
  const count = await validateSitemap(text, baseUrl);
  console.log(`Validated ${count} canonical sitemap URLs.`);
});

await checkSite(publicReadChecks.trending, async () => {
  // The worker builds feeds by calling api.nostrmash.com from Cloudflare
  // datacenter IPs; feed readers and integrators hit it from server IPs too.
  // A bot-management challenge here breaks both, so probe it directly.
  const response = await fetchWithRetry(
    "https://api.nostrmash.com/api/v1/discovery/notes/trending?window=24h&limit=1"
  );
  if (response.status !== 200) throw new Error(await describeFailure(response));
  const contentType = mediaType(response);
  if (contentType !== "application/json") {
    throw new Error(`expected JSON, got ${contentType}`);
  }
  validateTrendingNotes(await readBody(response, "json"));
});

if (requireRelayManagerV2) {
  await check("Relay Manager account lookup on the deployed Worker", async () => {
    const response = await fetchWithRetry(
      `${baseUrl}/api/relay-manager/config?pubkey=${relayAccount}`
    );
    if (!response.ok) throw new Error(await describeFailure(response));
    const { account } = await readBody(response, "json");
    if (account?.pubkey !== relayAccount || !Array.isArray(account.roles)) {
      throw new Error("Account lookup returned an unexpected configuration");
    }
  });
}

await check("Relay Manager verifier POST on the deployed Worker", async () => {
  const pubkey = relayAccount;
  const created_at = Math.floor(Date.now() / 1000);
  const kind = 10002;
  const tags = [];
  const content = "";
  const id = createHash("sha256")
    .update(JSON.stringify([0, pubkey, created_at, kind, tags, content]))
    .digest("hex");
  // An invalid signature exercises the POST without dialing any relay.
  const response = await fetchWithRetry(`${baseUrl}/api/relay-manager/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      event: { id, pubkey, created_at, kind, tags, content, sig: "0".repeat(128) },
      relays: ["wss://relay.damus.io"],
    }),
  });
  if (!response.ok) throw new Error(await describeFailure(response));
  if (!/\bno-store\b/i.test(response.headers.get("cache-control") ?? "")) {
    throw new Error("Relay verification response is missing no-store");
  }
  const result = await readBody(response, "json");
  if (result.signature_valid !== false || result.sample_verified !== false) {
    throw new Error("Relay verification did not reject the invalid signature");
  }
});

await check("Relay Manager optimizer POST on the deployed Worker", async () => {
  const pubkey = relayAccount;
  const response = await fetchWithRetry(`${baseUrl}/api/relay-manager/optimize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pubkey, roles: ["public_inbox"], preset: "balanced" }),
  });
  if (!response.ok) throw new Error(await describeFailure(response));
  if (!/\bno-store\b/i.test(response.headers.get("cache-control") ?? "")) {
    throw new Error("Relay optimization response is missing no-store");
  }
  const plan = await readBody(response, "json");
  if (plan.pubkey !== pubkey || !Array.isArray(plan.roles)) {
    throw new Error("Relay optimizer returned an unexpected preview");
  }
});

if (requireRelayManagerV2) {
  await check("Relay Manager v2 frontend is deployed", async () => {
    const { text } = await fetchText("/relays/manager", "text/html");
    if (!text.includes('data-relay-manager-contract="relay-config-v1"')) {
      throw new Error("The frontend did not advertise relay-config-v1");
    }
  });

  await check("Relay Manager v2 exact draft and scoped application contract", async () => {
    const pubkey = relayAccount;
    const response = await fetchWithRetry(`${baseUrl}/api/relay-manager/optimize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pubkey,
        preset: "balanced",
        roles: ["public_inbox", "public_outbox"],
        desired_relays: {
          public_inbox: ["wss://nos.lol", "wss://relay.damus.io"],
          public_outbox: ["wss://nos.lol", "wss://relay.damus.io"],
        },
        allow_create: true,
      }),
    });
    if (!response.ok) throw new Error(await describeFailure(response));
    const { proposal } = await readBody(response, "json");
    if (
      proposal?.application_contract !== "relay-config-v1" ||
      proposal.scope_validated !== true ||
      !proposal.event_groups?.some(({ coordinate }) => coordinate?.kind === 10002)
    ) {
      throw new Error(
        "The optimizer did not validate the scoped exact draft under relay-config-v1"
      );
    }
  });
}

await checkSite("trending notes RSS", async () => {
  const { text, contentType } = await fetchText("/feeds/trending-notes.xml");
  if (!/rss|xml/i.test(contentType)) throw new Error(`unexpected type ${contentType}`);
  if (!text.includes("<rss") || !text.includes("<channel>")) {
    throw new Error("invalid RSS document");
  }
});

await checkSite("oEmbed", async () => {
  const noteUrl = `${baseUrl}/notes/${"a".repeat(64)}`;
  const response = await fetchWithRetry(`${baseUrl}/api/oembed?url=${encodeURIComponent(noteUrl)}`);
  if (!response.ok) throw new Error(await describeFailure(response));
  const json = await readBody(response, "json");
  if (json.type !== "rich") throw new Error(`unexpected type ${json.type}`);
  if (!String(json.html).includes("/embed/notes/")) throw new Error("missing embed iframe");
});

await checkSite("home OG + JSON-LD", async () => {
  const { text } = await fetchText("/", "text/html");
  if (!/property=["']og:title["']/.test(text)) throw new Error("missing og:title");
  const match = text.match(
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/i
  );
  if (!match) throw new Error("missing JSON-LD script");
  const parsed = JSON.parse(match[1]);
  if (parsed["@type"] !== "WebSite") throw new Error(`unexpected @type ${parsed["@type"]}`);
});

await checkSite("default opengraph-image", async () => {
  const response = await fetchWithRetry(`${baseUrl}/opengraph-image`);
  if (!response.ok) throw new Error(await describeFailure(response));
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("image/")) {
    throw new Error(`expected image/*, got ${contentType}`);
  }
});

await checkSite("CSP nonce on home", async () => {
  const response = await fetchWithRetry(`${baseUrl}/`);
  if (!response.ok) throw new Error(await describeFailure(response));
  const csp = response.headers.get("content-security-policy") ?? "";
  if (!/script-src[^;]*'nonce-/.test(csp)) throw new Error("missing script nonce");
  if (/script-src[^;]*'unsafe-inline'/.test(csp)) {
    throw new Error("script-src still allows unsafe-inline");
  }
  if (/script-src[^;]*unsafe-eval/.test(csp)) {
    throw new Error("production script-src allows unsafe-eval");
  }
  if (/connect-src[^;]*localhost/.test(csp)) {
    throw new Error("production connect-src allows localhost");
  }
  if (response.headers.get("x-content-type-options") !== "nosniff") {
    throw new Error("missing nosniff");
  }
  if (response.headers.get("referrer-policy") !== "strict-origin-when-cross-origin") {
    throw new Error(`unexpected referrer policy: ${response.headers.get("referrer-policy")}`);
  }
});

const failures = Object.keys(observed).filter((name) => observed[name] === "failure");
const challenges = Object.keys(observed).filter((name) => observed[name] === "challenge");
const networkErrors = Object.keys(observed).filter((name) => observed[name] === "network");

if (confirm || (corroborate && (required.length || challenges.length || networkErrors.length))) {
  const network = await probeNetwork(baseUrl).catch((error) => {
    console.warn(`Could not identify the probe network: ${error.message}`);
    return null;
  });
  if (confirm) {
    const result = confirmEdgeReport(primary, observed, network, required);
    const describeNetwork = (value) =>
      value
        ? `${value.prefix} (AS ${value.asns.join(", ")}, ${value.colo ?? "unknown colo"})`
        : "unknown";
    console.log(
      `Public egress: primary ${describeNetwork(primary?.network)}, confirmation ${describeNetwork(network)}.`
    );
    if (result.independent) {
      console.log(`Independent public networks: ${primary.network.prefix} and ${network.prefix}`);
    } else {
      console.warn("MONITOR INCONCLUSIVE: could not establish independent public networks.");
    }
    if (result.missing.length || !primary?.observed) {
      console.error(`MONITOR MISSING: ${result.missing.join(", ") || "primary report"}`);
    }
    if (result.failed.length) {
      console.error(`APPLICATION CHECKS FAILED: ${result.failed.join(", ")}`);
    }
    if (result.confirmed.length) {
      console.error(
        `CONFIRMED PUBLIC-EDGE CHALLENGE on both networks: ${result.confirmed.join(", ")}`
      );
    }
    const singleNetwork = result.challenged.filter((name) => !result.confirmed.includes(name));
    if (singleNetwork.length) {
      console.warn(`EDGE CHALLENGE without independent reproduction: ${singleNetwork.join(", ")}`);
    }
    if (result.inconclusive.length) {
      console.warn(
        `Unavailable or incomplete public observations: ${result.inconclusive.join(", ")}`
      );
    }
    if (result.status === 0) console.log("Public checks passed with independent observations.");
    process.exit(result.status);
  }
  if (!process.env.GITHUB_OUTPUT) throw new Error("--corroborate requires GitHub step outputs");
  appendFileSync(process.env.GITHUB_OUTPUT, `report=${JSON.stringify({ network, observed })}\n`);
  if (failures.length) process.exit(1);
  console.log("Independent public confirmation requested.");
} else if (failures.length) {
  console.error(`Application checks failed: ${failures.join(", ")}`);
  process.exit(1);
} else if (challenges.length) {
  console.error(`PUBLIC-EDGE CHALLENGE: ${challenges.join(", ")}`);
  process.exit(2);
} else if (networkErrors.length) {
  console.error(`MONITOR INCONCLUSIVE: ${networkErrors.join(", ")}`);
  process.exit(3);
} else {
  console.log(`All prod-validate checks passed against ${baseUrl}`);
}
