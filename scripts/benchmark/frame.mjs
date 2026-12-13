// Offline processing cost excludes the network and video decoding. The source
// uses the same indexed MP4 container layout as a one-keyframe preview.
import {
  buildPreviewMp4,
  locatePreviewSample,
  planMoovFetch,
} from "../../lib/media/video-preview.ts";
const entry = new Uint8Array(86);
const view = new DataView(entry.buffer);
view.setUint32(0, entry.length);
entry.set(new TextEncoder().encode("avc1"), 4);
view.setUint16(32, 640);
view.setUint16(34, 480);
const sample = new Uint8Array(64 * 1024);
const file = buildPreviewMp4(sample, {
  width: 640,
  height: 480,
  timescale: 1000,
  duration: 40,
  offset: 0,
  size: sample.length,
  sampleEntry: entry,
});
export function processFrames(n) {
  let bytes = 0;
  for (let i = 0; i < n; i++) {
    if (planMoovFetch(file, file.length).kind !== "ready") throw new Error("Missing index");
    const located = locatePreviewSample(file);
    if (!located || located.size !== sample.length) throw new Error("Invalid index");
    bytes += buildPreviewMp4(
      file.subarray(located.offset, located.offset + located.size),
      located
    ).length;
  }
  return { frames: n, bytes };
}
