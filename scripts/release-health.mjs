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

const url = "https://nostrmash-web.birwix.workers.dev/ops/release-health";
const marker = `data-ready-commit="${process.env.GITHUB_SHA}"`;
for (let attempt = 1; attempt <= 5; attempt++) {
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${value}`, Accept: "text/html" },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const html = await response.text();
    if (!html.includes(marker)) throw new Error("missing readiness marker for this commit");
    const version = html.match(/data-worker-version="([0-9a-f-]{36})"/)?.[1];
    if (!version) throw new Error("missing deployed Worker version");
    console.log(`Rendered commit ${process.env.GITHUB_SHA} on Worker ${version} with a ready API.`);
    break;
  } catch (error) {
    if (attempt === 5) throw error;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}
