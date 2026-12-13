import assert from "node:assert/strict";

const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 1023 && port < 65536, "Supply a loopback Worker port");
const frontend = `http://127.0.0.1:${port}`;

const response = await fetch(`${frontend}/__benchmark/stream-abort`, {
  signal: AbortSignal.timeout(8000),
});
if (!response.ok) throw new Error(await response.text());
assert.deepEqual(await response.json(), { cancelled: true });
console.log(
  "Worker cancelled insights transport after streaming HTML without starting more calls."
);
