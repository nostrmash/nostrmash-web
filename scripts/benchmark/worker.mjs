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

// Miniflare's local HTTP ingress may not forward a socket disconnect to the
// application Worker. Deliver the incoming abort in workerd after a real SSR
// chunk, with the fixture transport still pending, and observe it at the API.
async function checkStreamAbort(url, env, ctx) {
  const abort = new AbortController();
  const target = new URL(`/profiles/${"f4".repeat(32)}?insights=1`, url);
  const response = await worker.fetch(new Request(target, { signal: abort.signal }), env, ctx);
  if (response.status !== 200 || !response.body) throw new Error("Missing fixture HTML stream");
  const reader = response.body.getReader();
  const first = await reader.read();
  const fixture = async () => {
    const state = await fetch("http://127.0.0.1:18885/__benchmark/count");
    return state.json();
  };
  const pending = await fixture();
  if (!first.value?.byteLength || pending.stream.started !== pending.stream.closed + 1)
    throw new Error("Missing a single pending backend request during streaming");
  abort.abort();
  for (let attempt = 0; attempt < 80; attempt++) {
    const current = await fixture();
    if (current.stream.closed === pending.stream.closed + 1) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const { calls } = await fixture();
      if (calls !== current.stream.callsAtClose) throw new Error("Post-abort backend calls");
      await reader.cancel().catch(() => undefined);
      return Response.json({ cancelled: true });
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("The Worker did not cancel the pending backend request");
}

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
    const bindings = { ...env, NEXT_INC_CACHE_R2_BUCKET: wrapped };
    if (new URL(request.url).pathname === "/__benchmark/stream-abort")
      return checkStreamAbort(request.url, bindings, ctx);
    return worker.fetch(request, bindings, ctx);
  },
};

export default instrumentedWorker;
