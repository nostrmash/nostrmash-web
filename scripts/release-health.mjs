// The job grants only this workflow a short-lived production identity.
const audience = "https://nostrmash.com/ops/release-health";
const tokenUrl = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
tokenUrl.searchParams.set("audience", audience);
const identity = await fetch(tokenUrl, {
  headers: { Authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
  signal: AbortSignal.timeout(10000),
  redirect: "error",
});
if (!identity.ok) throw new Error(`GitHub identity request returned ${identity.status}`);
const { value } = await identity.json();
if (!value) throw new Error("GitHub did not issue an identity token");

const alternate = "https://nostrmash-web.birwix.workers.dev/ops/release-health";
const sha = process.env.EXPECTED_RELEASE_SHA;
const expectedVersion = process.env.EXPECTED_WORKER_VERSION;
if (!/^[a-f0-9]{40}$/.test(sha ?? "") || !expectedVersion) {
  throw new Error("Missing verified release identity");
}
const marker = `data-ready-commit="${sha}"`;
const probe = (url) =>
  fetch(`${url}?sha=${sha}`, {
    headers: { Authorization: `Bearer ${value}`, Accept: "text/html" },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
for (let attempt = 1; attempt <= 5; attempt++) {
  try {
    let response = await probe(audience);
    let hostname = "canonical";
    if (response.status === 403 && response.headers.get("cf-mitigated") === "challenge") {
      await response.body?.cancel();
      response = await probe(alternate);
      hostname = "alternate after canonical challenge";
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const html = await response.text();
    if (!html.includes(marker)) throw new Error("missing readiness marker for this commit");
    const version = html.match(/data-worker-version="([0-9a-f-]{36})"/)?.[1];
    if (version !== expectedVersion) throw new Error("unexpected deployed Worker version");
    console.log(`Rendered commit ${sha} on Worker ${version} (${hostname}).`);
    break;
  } catch (error) {
    if (attempt === 5) throw error;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}
