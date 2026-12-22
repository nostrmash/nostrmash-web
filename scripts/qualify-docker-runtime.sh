#!/usr/bin/env bash
set -euo pipefail

image=${1:?Pass the tag of the built standalone image}
container=$(docker run --detach --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges \
  --tmpfs /tmp:size=32m,mode=1777 \
  --tmpfs /app/.next/cache:size=96m,uid=1000,gid=1000 \
  --tmpfs /app/state:size=64m,uid=1000,gid=1000 "$image")
trap 'docker rm --force "$container" >/dev/null' EXIT

if ! docker exec "$container" node --input-type=module -e '
  import sharp from "sharp";
  import { setTimeout } from "node:timers/promises";

  if (process.getuid() === 0) throw new Error("Runtime process must run as non-root");
  const { info } = await sharp("public/icon-512.png").resize(96).webp().toBuffer({ resolveWithObject: true });
  if (info.width !== 96 || info.format !== "webp") throw new Error("Native Sharp conversion failed");

  for (let attempt = 0; attempt < 30; attempt++) {
    const response = await fetch("http://127.0.0.1:3000/ops/health", {
      signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    if (response?.status === 204) {
      console.log(`${process.version} ${process.arch}: standalone health and native WebP verified offline`);
      process.exit(0);
    }
    await setTimeout(1000);
  }
  throw new Error("Standalone runtime did not become healthy with networking disabled");
'; then
  docker logs "$container"
  exit 1
fi
