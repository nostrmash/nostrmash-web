const sitemapNamespace = "http://www.sitemaps.org/schemas/sitemap/0.9";
const canonicalPaths = ["/", "/search", "/trending/notes", "/relays/health"];

function robotsAllows(groups, agent, path) {
  const specific = groups.filter(({ agents }) => agents.includes(agent));
  const matching = specific.length ? specific : groups.filter(({ agents }) => agents.includes("*"));
  const rules = matching
    .flatMap(({ rules }) => rules)
    .filter(({ pattern }) => {
      const anchored = pattern.endsWith("$");
      const value = anchored ? pattern.slice(0, -1) : pattern;
      const regex = value
        .split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
      return new RegExp(`^${regex}${anchored ? "$" : ""}`).test(path);
    });
  const priority = (rule) => rule.pattern.replace(/[*$]/g, "").length;
  rules.sort((a, b) => priority(b) - priority(a) || Number(b.allow) - Number(a.allow));
  return rules[0]?.allow ?? true;
}

export function validateRobots(text, baseUrl) {
  const sitemap = new URL("/sitemap.xml", baseUrl).href;
  const sitemaps = [];
  const groups = [];
  let group;
  for (const line of text.split(/\r?\n/)) {
    const directive = /^\s*([a-z-]+)\s*:\s*([^#]*)/i.exec(line);
    if (!directive) continue;
    const [, name, raw] = directive;
    const value = raw.trim();
    switch (name.toLowerCase()) {
      case "sitemap":
        sitemaps.push(value);
        break;
      case "user-agent":
        if (!group || group.hasRules) {
          group = { agents: [], rules: [], hasRules: false };
          groups.push(group);
        }
        group.agents.push(value.toLowerCase());
        break;
      case "allow":
      case "disallow":
        if (group) {
          group.hasRules = true;
          if (value) group.rules.push({ allow: name.toLowerCase() === "allow", pattern: value });
        }
        break;
    }
  }
  if (!sitemaps.includes(sitemap)) throw new Error(`missing Sitemap directive for ${sitemap}`);
  if (!groups.some(({ agents }) => agents.includes("*"))) {
    throw new Error("missing default robots directives");
  }
  for (const agent of ["*", "googlebot"]) {
    for (const path of [...canonicalPaths, "/sitemap.xml"]) {
      if (!robotsAllows(groups, agent, path)) {
        throw new Error(`robots.txt disallows ${path} for ${agent}`);
      }
    }
  }
  for (const path of ["/api/", "/notes/", "/profiles/", "/search?q=nostr"]) {
    if (robotsAllows(groups, "*", path)) {
      throw new Error(`robots.txt is missing the intended crawl restriction for ${path}`);
    }
  }
}

export async function validateSitemap(text, baseUrl) {
  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM(text, { contentType: "application/xml" });
  try {
    const { document } = window;
    const root = document.documentElement;
    if (document.doctype || root.localName !== "urlset" || root.namespaceURI !== sitemapNamespace) {
      throw new Error("invalid sitemap urlset or namespace");
    }
    const origin = new URL(baseUrl).origin;
    const urls = new Set();
    for (const entry of root.children) {
      if (entry.localName !== "url" || entry.namespaceURI !== sitemapNamespace) {
        throw new Error("unexpected element in sitemap urlset");
      }
      const locations = [...entry.children].filter(
        (child) => child.localName === "loc" && child.namespaceURI === sitemapNamespace
      );
      if (locations.length !== 1 || locations[0].children.length) {
        throw new Error("each sitemap entry must have one text-only loc");
      }
      const location = locations[0].textContent.trim();
      const url = new URL(location);
      if (
        url.origin !== origin ||
        url.href !== location ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        urls.has(location)
      ) {
        throw new Error(`invalid or duplicate canonical sitemap URL: ${location}`);
      }
      urls.add(location);
    }
    for (const path of canonicalPaths) {
      if (!urls.has(new URL(path, origin).href)) {
        throw new Error(`missing canonical sitemap URL for ${path}`);
      }
    }
    return urls.size;
  } finally {
    window.close();
  }
}

export function validateTrendingNotes(payload) {
  if (payload?.degraded === true) throw new Error("backend returned degraded trending notes");
  if (
    payload?.window !== "24h" ||
    !Array.isArray(payload.notes) ||
    payload.notes.length > 1 ||
    !payload.notes.every((note) => {
      const id = note?.id ?? note?.event_id;
      return (
        typeof id === "string" &&
        /^[a-f0-9]{64}$/i.test(id) &&
        (note.kind === undefined || note.kind === 1)
      );
    })
  ) {
    throw new Error("unexpected trending notes payload");
  }
}
