#!/usr/bin/env bash
# Linux, Docker Engine, pnpm and a completed pnpm cf:build. Every runtime URL is local.
set -euo pipefail
out=$(mktemp -d)
container="nostrmash-cost-bench-$$"
image="nostrmash-local-bench:$$"
fixture_pid=""
worker_pid=""
finish() {
  if [[ -n "$worker_pid" ]]; then kill "$worker_pid" 2>/dev/null || true; fi
  if [[ -n "$fixture_pid" ]]; then kill "$fixture_pid" 2>/dev/null || true; fi
  docker stop -t 10 "$container" >/dev/null 2>&1 || true
}
trap finish EXIT
wait_for() {
  for _ in {1..120}; do
    if curl --silent --fail --max-time 2 "$1" >/dev/null; then return; fi
    sleep 1
  done
  echo "Timed out waiting for $1" >&2
  return 1
}
start_fixture() {
  MOCK_API_FORCE_DOWN="$1" MOCK_API_BENCHMARK=1 MOCK_API_PORT=18885 node e2e/mock-api.mjs >"$out/mock.log" 2>&1 &
  fixture_pid=$!
  wait_for http://127.0.0.1:18885/healthz
}
exercise() {
  node scripts/benchmark/run.mjs "$1"
  kill "$fixture_pid"
  wait "$fixture_pid" || true
  start_fixture 1
  curl --silent --show-error --max-time 20 --output /dev/null --write-out 'Backend unavailable: HTTP %{http_code}, %{time_total}s, %{size_download} bytes\n' "http://127.0.0.1:$1/?lang=de"
  kill "$fixture_pid"
  wait "$fixture_pid" || true
  start_fixture 0
}

docker build -t "$image" .
start_fixture 0
run_worker() {
  local project=$1 label=$2 port=$3 state="$out/state-$3"
  (cd "$project" && exec pnpm exec wrangler dev --local --config scripts/benchmark/wrangler.jsonc --port "$port" --ip 127.0.0.1 --persist-to "$state") >"$out/workerd.log" 2>&1 &
  worker_pid=$!
  if ! wait_for "http://127.0.0.1:$port/__benchmark/runtime"; then tail -30 "$out/workerd.log"; exit 1; fi
  echo "$label"
  python3 scripts/benchmark/workerd-usage.py "$worker_pid"
  du -sk "$state"
  exercise "$port"
  curl -fsS --write-out ' offline frame batch seconds=%{time_total}\n' "http://127.0.0.1:$port/__benchmark/frame"
  curl -fsS "http://127.0.0.1:$port/__benchmark/runtime"
  echo
  python3 scripts/benchmark/workerd-usage.py "$worker_pid"
  du -sk "$state"
  kill "$worker_pid"
  wait "$worker_pid" || true
  worker_pid=""
}
if [[ -n "${BENCHMARK_BASE_REV:-}" ]]; then
  base="$out/base"
  mkdir -p "$base"
  git archive "$BENCHMARK_BASE_REV" | tar -x -C "$base"
  if cmp -s pnpm-lock.yaml "$base/pnpm-lock.yaml"; then
    cp -al node_modules "$base/"
  else
    (cd "$base" && pnpm install --frozen-lockfile)
  fi
  mkdir -p "$base/scripts/benchmark"
  cp scripts/benchmark/{worker.mjs,frame.mjs,wrangler.jsonc} "$base/scripts/benchmark/"
  (cd "$base" && NOSTRMASH_API_BASE_URL=http://127.0.0.1:18885 pnpm cf:build) >"$out/base-build.log" 2>&1 || { tail -30 "$out/base-build.log"; exit 1; }
  run_worker "$base" "Baseline OpenNext / workerd" 18888
fi
run_worker "$PWD" "Patched OpenNext / workerd" 18886

docker run --rm -d --name "$container" --network host --cpus=2 --memory=1536m --read-only \
  --tmpfs /tmp:size=32m,mode=1777 --tmpfs /app/.next/cache:size=96m,uid=1000,gid=1000 \
  --tmpfs /app/state:size=64m,uid=1000,gid=1000 --cap-drop ALL --security-opt=no-new-privileges \
  -e HOSTNAME=127.0.0.1 -e PORT=18887 -e NOSTRMASH_API_BASE_URL=http://127.0.0.1:18885 "$image" >/dev/null
wait_for http://127.0.0.1:18887/ops/health
echo 'Standalone Node / Docker'
docker exec "$container" cat /sys/fs/cgroup/cpu.stat
exercise 18887
docker exec "$container" cat /sys/fs/cgroup/cpu.stat /sys/fs/cgroup/memory.peak
docker exec "$container" du -sk /app/state /app/.next/cache
docker exec -i "$container" sh -c 'cat > /tmp/video-preview.ts' < lib/media/video-preview.ts
sed 's|../../lib/media/video-preview.ts|./video-preview.ts|' scripts/benchmark/frame.mjs >"$out/frame.mjs"
docker exec -i "$container" sh -c 'cat > /tmp/frame.mjs' < "$out/frame.mjs"
docker exec "$container" node --input-type=module -e 'import {processFrames} from "/tmp/frame.mjs"; const start=performance.now(); const cpu=process.cpuUsage(); console.log({...processFrames(100), ms:performance.now()-start, cpuMicros:process.cpuUsage(cpu)})'
