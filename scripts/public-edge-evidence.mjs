import { independentNetworks } from "./probe-network.mjs";

export const publicReadChecks = {
  robots: "robots.txt",
  sitemap: "sitemap.xml",
  trending: "public trending notes API",
};

export function confirmEdgeReport(primary, observed, network, required = []) {
  const expected = new Set([...required, ...Object.keys(primary?.observed ?? {})]);
  const missing = [...expected].filter(
    (name) =>
      !primary?.observed?.[name] ||
      ((required.includes(name) || primary.observed[name] !== "pass") && !observed[name])
  );
  const failed = [...expected].filter(
    (name) => primary?.observed?.[name] === "failure" || observed[name] === "failure"
  );
  const challenged = [...expected].filter(
    (name) => primary?.observed?.[name] === "challenge" || observed[name] === "challenge"
  );
  const independent = independentNetworks(primary?.network, network);
  const confirmed = independent
    ? challenged.filter(
        (name) => primary.observed[name] === "challenge" && observed[name] === "challenge"
      )
    : [];
  const inconclusive = [...expected].filter(
    (name) =>
      primary?.observed?.[name] === "network" ||
      observed[name] === "network" ||
      observed[name] === "challenge" ||
      (required.includes(name) && primary?.observed?.[name] === "challenge")
  );
  let status = 0;
  if (failed.length) status = 1;
  else if (confirmed.length) status = 2;
  else if (!expected.size || missing.length) status = 4;
  else if (!independent || inconclusive.length) status = 3;
  return { missing, failed, challenged, confirmed, inconclusive, independent, status };
}
