// Aggregate only. Run with a read-only Cloudflare Analytics token and keep output private.
const {
  CLOUDFLARE_API_TOKEN: token,
  CLOUDFLARE_ACCOUNT_ID: account,
  CLOUDFLARE_ZONE_ID: zone,
  WORKERS_RECORDED_SPEND_USD: recordedSpend,
  WORKERS_CAP_USD: spendingCap,
} = process.env;
const [startArg, endArg, ...flags] = process.argv.slice(2);
const withLogSamples = flags.includes("--log-samples");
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

const cpuRoutes = {
  profiles: { matcher: "profiles/", weight: 0.59 },
  notes: { matcher: "notes/", weight: 0.15 },
  search: { matcher: String.raw`search(\?|$)`, weight: 0.18 },
  hashtags: { matcher: "hashtags/", weight: 0.08 },
};

const logFilter = (key, operation, type, value) => ({ key, operation, type, value });

async function logAggregates(from, to, { filters, ...parameters }) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/workers/observability/telemetry/query`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({
        queryId: "nostrmash-frontend-release-window",
        view: "calculations",
        dry: true,
        chartType: "aggregate",
        ignoreSeries: true,
        timeframe: { from: Date.parse(from), to: Date.parse(to) },
        parameters: {
          ...parameters,
          filters: [logFilter("$metadata.service", "eq", "string", "nostrmash-web"), ...filters],
        },
      }),
    }
  );
  if (!response.ok) throw new Error(`Workers Logs unavailable HTTP ${response.status}`);
  const { result } = await response.json();
  return result?.calculations ?? [];
}

async function routeCpu(from, to) {
  const cpu = "$workers.cpuTimeMs";
  const estimates = await Promise.all(
    Object.entries(cpuRoutes).map(async ([name, { matcher, weight }]) => {
      const results = await logAggregates(from, to, {
        filters: [
          logFilter(
            "$workers.event.request.url",
            "regex",
            "string",
            String.raw`^https://nostrmash\.com/` + matcher
          ),
          logFilter("$workers.event.response.status", "eq", "number", 200),
          logFilter(cpu, "exists", "number"),
        ],
        calculations: [
          { operator: "count", alias: "count" },
          { operator: "sum", key: cpu, keyType: "number", alias: "cpuMs" },
          { operator: "avg", key: cpu, keyType: "number", alias: "meanCpuMs" },
        ],
      });
      const values = Object.fromEntries(
        results.map(({ alias, aggregates }) => [alias, aggregates[0]?.value])
      );
      return [name, { weight, ...values }];
    })
  );
  return Object.fromEntries(estimates);
}

async function documentOutcomes(from, to) {
  const [results] = await logAggregates(from, to, {
    filters: [logFilter("message", "eq", "string", "document_cache")],
    calculations: [{ operator: "count" }],
    groupBys: ["route", "mode", "outcome"].map((value) => ({ value, type: "string" })),
    limit: 100,
  });
  return (results?.aggregates ?? []).map(({ groups, value, sampleInterval }) => ({
    groups,
    count: value,
    sampleInterval,
  }));
}

function estimatedGrossUsageUsd(sum) {
  // Standard marginal rates before the shared monthly allowances.
  return (sum.requests * 0.3 + (sum.cpuTimeUs / 1000) * 0.02) / 1_000_000;
}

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
      versions:workersInvocationsAdaptive(limit:20,filter:{${workerFilter}}){
        ${workerStats} dimensions{scriptVersion}
      }
      statuses:workersInvocationsAdaptive(limit:30,filter:{${workerFilter}}){
        ${workerStats} dimensions{status httpResponseStatus}
      }
      backend:workersSubrequestsAdaptiveGroups(limit:30,filter:{${workerFilter},hostname:"api.nostrmash.com"}){
        sum{subrequests responseBodySize} dimensions{httpResponseStatus}
      }
      accountInvocations:workersInvocationsAdaptive(limit:1,filter:{${time}}){sum{requests cpuTimeUs}}
      r2:r2OperationsAdaptiveGroups(limit:30,filter:{${time},bucketName:"nostrmash-web-opennext-cache"}){
        sum{requests} dimensions{actionType}
      }
    }
    zones(filter:{zoneTag:"${zone}"}){
      canonical:httpRequestsAdaptiveGroups(limit:100,filter:{${time},requestSource:"eyeball",clientRequestHTTPHost:"nostrmash.com"}){
        count dimensions{edgeResponseStatus securityAction}
      }
      ${familyQueries.join("\n")}
    }
  }}`);
  const worker = r.accounts[0];
  const gross = worker.all[0]?.sum ? estimatedGrossUsageUsd(worker.all[0].sum) : 0;
  const accountGross = worker.accountInvocations[0]?.sum
    ? estimatedGrossUsageUsd(worker.accountInvocations[0].sum)
    : 0;
  const hours = (Date.parse(to) - Date.parse(from)) / 3_600_000;
  const capHours =
    accountGross > 0 && recordedSpend && spendingCap && +recordedSpend >= 0 && +spendingCap > 0
      ? (Math.max(0, +spendingCap - +recordedSpend) * hours) / accountGross
      : undefined;
  const unavailable = () => ({ outcome: "unavailable" });
  const logs = withLogSamples
    ? await Promise.all([
        routeCpu(from, to).catch(unavailable),
        documentOutcomes(from, to).catch(unavailable),
      ])
    : undefined;
  console.log(
    JSON.stringify({
      from,
      to,
      worker,
      external: r.zones[0],
      estimate: {
        frontendGrossUsd: gross,
        accountGrossUsd: accountGross,
        hoursToCapAtGrossRunRate: capHours,
      },
      routeCpu: logs?.[0],
      documentOutcomes: logs?.[1],
    })
  );
}
