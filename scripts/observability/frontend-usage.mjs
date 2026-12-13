// Aggregate only. Run with a read-only Cloudflare Analytics token and keep output private.
const {
  CLOUDFLARE_API_TOKEN: token,
  CLOUDFLARE_ACCOUNT_ID: account,
  CLOUDFLARE_ZONE_ID: zone,
} = process.env;
const [startArg, endArg] = process.argv.slice(2);
const start = new Date(startArg);
const end = new Date(endArg);
const day = 86400_000;
if (
  !token ||
  !/^[a-f0-9]{32}$/i.test(account ?? "") ||
  !/^[a-f0-9]{32}$/i.test(zone ?? "") ||
  !Number.isFinite(+start) ||
  !Number.isFinite(+end) ||
  start >= end ||
  +end - +start > 32 * day
) {
  throw new Error(
    "Provide Cloudflare account, zone and read-only token, and a UTC start/end up to 32 days apart."
  );
}

async function graphql(query) {
  const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Cloudflare analytics returned HTTP ${response.status}`);
  const result = await response.json();
  if (result.errors?.length)
    throw new Error("Analytics query unavailable. Check plan, permissions and retention.");
  return result.data.viewer;
}

const families = {
  profiles: "/profiles/%",
  notes: "/notes/%",
  search: "/search%",
  hashtags: "/hashtags/%",
  domains: "/domains/%",
  home: "/",
};

for (let point = +start; point < +end; point += day) {
  const from = new Date(point).toISOString();
  const to = new Date(Math.min(point + day, +end)).toISOString();
  const time = `datetime_geq:"${from}",datetime_lt:"${to}"`;
  const workerFilter = `${time},scriptName:"nostrmash-web",isPreview:0`;
  const workerStats = `sum{requests cpuTimeUs subrequests errors clientDisconnects}quantiles{cpuTimeP50 cpuTimeP95 cpuTimeP99}`;
  const familyQueries = Object.entries(families).map(
    ([name, path]) => `
    ${name}:httpRequestsAdaptiveGroups(limit:100,filter:{${time},requestSource:"eyeball",
      clientRequestHTTPHost:"nostrmash.com",clientRequestPath_like:"${path}"}) {
      count dimensions{edgeResponseStatus securityAction}
    }`
  );
  const r = await graphql(`{viewer {
    accounts(filter:{accountTag:"${account}"}) {
      all:workersInvocationsAdaptive(limit:1,filter:{${workerFilter}}){${workerStats}}
      statuses:workersInvocationsAdaptive(limit:30,filter:{${workerFilter}}){
        ${workerStats} dimensions{status httpResponseStatus}
      }
      r2:r2OperationsAdaptiveGroups(limit:30,filter:{${time},bucketName:"nostrmash-web-opennext-cache"}){
        sum{requests} dimensions{actionType}
      }
    }
    zones(filter:{zoneTag:"${zone}"}){${familyQueries.join("\n")}}
  }}`);
  console.log(JSON.stringify({ from, to, worker: r.accounts[0], external: r.zones[0] }));
}
