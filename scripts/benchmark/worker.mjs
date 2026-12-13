import { processFrames } from "./frame.mjs";
// Only the loopback benchmark config uses this entry point.
import worker, {
  BucketCachePurge,
  DOQueueHandler,
  DOShardedTagCache,
} from "../../cloudflare/worker.ts";
export { BucketCachePurge, DOQueueHandler, DOShardedTagCache };
const counts = { cacheReads: 0, cacheHits: 0, cacheWrites: 0, r2Gets: 0, r2Puts: 0 };
let instrumented = false;
function countCacheOperations() {
  if (instrumented) return;
  const proto = Object.getPrototypeOf(caches.default);
  const match = proto.match;
  const put = proto.put;
  proto.match = async function (...args) {
    counts.cacheReads++;
    const hit = await match.apply(this, args);
    if (hit) counts.cacheHits++;
    return hit;
  };
  proto.put = function (...args) {
    counts.cacheWrites++;
    return put.apply(this, args);
  };
  instrumented = true;
}
const instrumentedWorker = {
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === "/__benchmark/frame")
      return Response.json(processFrames(100));
    if (new URL(request.url).pathname === "/__benchmark/runtime") return Response.json(counts);
    countCacheOperations();
    const bucket = env.NEXT_INC_CACHE_R2_BUCKET;
    const wrapped = new Proxy(bucket, {
      get(target, prop) {
        const method = target[prop];
        if (typeof method !== "function") return method;
        return (...args) => {
          if (prop === "put") counts.r2Puts++;
          if (prop === "get") counts.r2Gets++;
          return method.apply(target, args);
        };
      },
    });
    return worker.fetch(request, { ...env, NEXT_INC_CACHE_R2_BUCKET: wrapped }, ctx);
  },
};

export default instrumentedWorker;
