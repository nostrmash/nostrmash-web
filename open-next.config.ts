import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import r2IncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";
import { withRegionalCache } from "@opennextjs/cloudflare/overrides/incremental-cache/regional-cache";

export default defineCloudflareConfig({
  // Next 16 checks tags on regional hits. The adapter can serve the regional
  // value immediately and refresh it from R2 in waitUntil after tag validation.
  // Regional hits therefore do not imply zero R2 reads.
  incrementalCache: withRegionalCache(r2IncrementalCache, { mode: "long-lived" }),
});
