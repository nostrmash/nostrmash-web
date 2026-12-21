#!/usr/bin/env node
/**
 * Post-deploy smoke checks against the live site.
 * Usage: node scripts/prod-validate.mjs [baseUrl] [--relay-posts-only | --relay-flow-only] [--require-relay-manager-v2]
 *
 * Optional validation credentials are sent only to the frontend origin.
 * Include the edge and upstream correlation IDs when reporting failures.
 */
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { independentNetworks, probeNetwork } from "./probe-network.mjs";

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

const primary = process.env.PRIMARY_EDGE_REPORT
  ? JSON.parse(process.env.PRIMARY_EDGE_REPORT)
  : null;
const checked = new Set();
const failures = [];
const challenges = [];

class EdgeChallenge extends Error {}

const publicHeaders = {
  Accept: "*/*",
  "User-Agent": "Mozilla/5.0 (compatible; NostrMash-ProdValidate/1.0; +https://nostrmash.com)",
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithRetry(url, init = {}) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const response = await fetch(url, {
      ...init,
      headers: { ...publicHeaders, ...(init.headers ?? {}) },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (response.headers.get("cf-mitigated") === "challenge") {
      const ray = response.headers.get("cf-ray") || "unavailable";
      await response.body?.cancel();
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
    lastError = response.status;
    await response.body?.cancel().catch(() => undefined);
    await sleep(Math.max(400 * 2 ** (attempt - 1), Number.isFinite(until) ? until : 0));
  }
  throw new Error(`HTTP ${lastError}`);
}

async function check(name, fn) {
  if (primary && !primary.challenges.includes(name)) return;
  checked.add(name);
  const started = performance.now();
  const elapsed = () => `${Math.round(performance.now() - started)}ms`;
  try {
    await fn();
    console.log(`PASS  ${name} (${elapsed()})`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof EdgeChallenge) {
      challenges.push(name);
      console.warn(`EDGE CHALLENGE  ${name} (${elapsed()}): ${message}`);
      return;
    }
    failures.push(`${name}: ${message}`);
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

async function fetchText(path, expectedType) {
  const response = await fetchWithRetry(`${baseUrl}${path}`);
  if (!response.ok) {
    throw new Error(await describeFailure(response));
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (expectedType && !contentType.includes(expectedType)) {
    throw new Error(`expected content-type containing ${expectedType}, got ${contentType}`);
  }
  return { response, text: await response.text(), contentType };
}

const checkSite = relayPostsOnly || relayFlowOnly ? async () => {} : check;

await checkSite("robots.txt", async () => {
  const { text } = await fetchText("/robots.txt", "text/plain");
  if (!/Sitemap:/i.test(text)) throw new Error("missing Sitemap directive");
});

await checkSite("sitemap.xml", async () => {
  const { text } = await fetchText("/sitemap.xml", "xml");
  if (!text.includes("<urlset")) throw new Error("missing urlset");
});

await checkSite("backend API reachable from datacenter clients", async () => {
  // The worker builds feeds by calling api.nostrmash.com from Cloudflare
  // datacenter IPs; feed readers and integrators hit it from server IPs too.
  // A bot-management challenge here breaks both, so probe it directly.
  const response = await fetchWithRetry(
    "https://api.nostrmash.com/api/v1/discovery/notes/trending?window=24h&limit=1"
  );
  if (!response.ok) throw new Error(await describeFailure(response));
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    throw new Error(`expected JSON, got ${contentType}`);
  }
});

if (requireRelayManagerV2) {
  await check("Relay Manager account lookup on the deployed Worker", async () => {
    const response = await fetchWithRetry(
      `${baseUrl}/api/relay-manager/config?pubkey=${relayAccount}`
    );
    if (!response.ok) throw new Error(await describeFailure(response));
    const { account } = await response.json();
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
  const result = await response.json();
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
  const plan = await response.json();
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
    const { proposal } = await response.json();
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
  const json = await response.json();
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

if (failures.length) {
  console.error(
    `\nApplication checks failed: ${failures.length}. See the individual FAIL results above.`
  );
  process.exit(1);
}

if (primary || (challenges.length && args.includes("--corroborate"))) {
  const network = await probeNetwork(baseUrl).catch((error) => {
    console.warn(`Could not identify the probe network: ${error.message}`);
    return null;
  });
  if (primary) {
    if (!primary.challenges.length || !primary.challenges.every((name) => checked.has(name))) {
      console.error("MONITOR INCONCLUSIVE: could not independently check every affected route.");
      process.exit(3);
    }
    if (!network) {
      console.error("MONITOR INCONCLUSIVE: could not identify the confirmation network.");
      process.exit(3);
    }
    const independent = independentNetworks(primary.network, network);
    if (independent) {
      console.log(`Public networks: ${primary.network.prefix} and ${network.prefix}`);
    } else {
      console.warn(
        `Confirmation runner was not on an independent public network (${primary.network.prefix} / ${network.prefix}).`
      );
    }
    if (challenges.length) {
      console.error(
        independent
          ? `CONFIRMED PUBLIC-EDGE CHALLENGE on both networks: ${challenges.join(", ")}`
          : `REPRODUCED PUBLIC-EDGE CHALLENGE on a second runner: ${challenges.join(", ")}`
      );
      process.exit(2);
    }
    if (!independent) {
      console.error("MONITOR INCONCLUSIVE: could not independently check every affected route.");
      process.exit(3);
    }
    console.log(
      `Single-network edge challenge. All ${checked.size} affected checks passed independently.`
    );
  } else {
    if (!process.env.GITHUB_OUTPUT) throw new Error("--corroborate requires GitHub step outputs");
    const report = JSON.stringify({ network, challenges });
    appendFileSync(process.env.GITHUB_OUTPUT, `report=${report}\n`);
    console.warn(
      `::warning::Cloudflare challenged ${challenges.length} public checks. Requesting independent confirmation.`
    );
  }
} else if (challenges.length) {
  console.error(
    `\n${challenges.length} public-edge check(s) challenged. See Cloudflare Ray IDs above.`
  );
  process.exit(2);
} else {
  console.log(`\nAll prod-validate checks passed against ${baseUrl}`);
}
