// A2A between real processes. First, always: Omega's client in this process and the stand-in peer
// (peer.ts) in another. Then, when they answer: agents built with the official A2A JavaScript SDK,
// not with Omega, each in its own Docker container (examples/docs/_fixtures/a2a-sdk-server):
//
//   docker run -d --name omega-a2a-sdk -p 127.0.0.1:41241:41241 \
//     -v "$PWD/examples/docs/_fixtures/a2a-sdk-server:/app:ro" -w /tmp node:22-alpine \
//     sh -c "npm install --no-save --no-audit --no-fund @a2a-js/sdk@0.3.14 express@5.1.0 >/dev/null && cp /app/server.mjs . && node server.mjs"
//   docker run -d --name omega-a2a-sdk-v1 -p 127.0.0.1:41242:41242 -e PORT=41242 \
//     -v "$PWD/examples/docs/_fixtures/a2a-sdk-server:/app:ro" -w /tmp node:22-alpine \
//     sh -c "npm install --no-save --no-audit --no-fund @a2a-js/sdk@1.3.0 express@5.1.0 >/dev/null && cp /app/server-v1.mjs . && node server-v1.mjs"
//   node scripts/docs/run-snippets.mjs --only ix2/a2a/sdk-interop
//
// The 1.3.0 agent also serves its native A2A 1.0 card (no top-level url) at /native/..., so the
// client's choice of the 0.3 interface from supportedInterfaces runs end to end.
//
// OMEGA_TEST_A2A_SDK_URL and OMEGA_TEST_A2A_SDK_V1_URL override the two base URLs. A server that does
// not answer skips its test by name.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { main as peerProcess } from "./peer-process.ts";
import { main } from "./sdk-interop.ts";

const SDK = process.env.OMEGA_TEST_A2A_SDK_URL ?? "http://127.0.0.1:41241";
const SDK_V1 = process.env.OMEGA_TEST_A2A_SDK_V1_URL ?? "http://127.0.0.1:41242";
const CARD = "/.well-known/agent-card.json";

async function answers(base: string): Promise<boolean> {
  try {
    return (await fetch(`${base}${CARD}`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}
const sdkUp = await answers(SDK);
const sdkV1Up = await answers(SDK_V1);

test("two processes: Omega's client here, the stand-in peer in a child process", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.equal(typeof peerProcess, "function");
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./peer-process.ts", import.meta.url))], {
    stdio: ["ignore", "pipe", "inherit"]
  });
  try {
    const [first] = (await once(child.stdout!, "data")) as [Buffer];
    const cardUrl = first.toString("utf8").trim().split("\n")[0]!;
    assert.match(cardUrl, /^http:\/\/127\.0\.0\.1:\d+\/\.well-known\/agent\.json$/);
    const run = await main(cardUrl);
    assert.equal(run.card.name, "fx-desk");
    assert.equal(run.task.status?.state, "completed");
    assert.equal(run.got.status?.state, "completed");
    assert.match(run.cancel, /^A2A JSON-RPC error -32002: /);
  } finally {
    child.kill();
  }
});

const expectSdkRun = (run: Awaited<ReturnType<typeof main>>, name: string) => {
  assert.equal(run.card.name, name);
  assert.equal(run.task.status?.state, "completed");
  assert.equal(run.task.artifacts?.[0]?.parts[0]?.text, "250 USD = 230.00 EUR at 0.92");
  assert.deepEqual(run.events.map((event) => event.kind), ["task", "status-update", "artifact-update", "status-update"]);
  assert.equal(run.events.at(-1)?.status?.state, "completed");
  assert.equal(run.got.status?.state, "completed");
  assert.equal(run.cancel, "A2A JSON-RPC error -32002: Task not cancelable: <task id>");
};

test(`the official @a2a-js/sdk 0.3.14 agent in Docker${sdkUp ? "" : ` (skipped: nothing answers at ${SDK}${CARD})`}`, { skip: !sdkUp }, async (t) => {
  t.mock.method(console, "log", () => {});
  const run = await main(`${SDK}${CARD}`);
  assert.equal(run.card.protocolVersion, "0.3.0");
  expectSdkRun(run, "fx-desk-sdk");
});

test(`the official @a2a-js/sdk 1.3.0 agent (A2A 1.0, legacyCompat) in Docker${sdkV1Up ? "" : ` (skipped: nothing answers at ${SDK_V1}${CARD})`}`, { skip: !sdkV1Up }, async (t) => {
  t.mock.method(console, "log", () => {});
  const run = await main(`${SDK_V1}${CARD}`);
  expectSdkRun(run, "fx-desk-sdk-v1");
});

test(`the same 1.3.0 agent through its native A2A 1.0 card (supportedInterfaces only)${sdkV1Up ? "" : ` (skipped: nothing answers at ${SDK_V1}${CARD})`}`, { skip: !sdkV1Up }, async (t) => {
  t.mock.method(console, "log", () => {});
  const run = await main(`${SDK_V1}/native${CARD}`);
  const card = run.card as { url?: string; supportedInterfaces?: { protocolVersion: string }[] };
  assert.equal(card.url, undefined);
  assert.deepEqual(card.supportedInterfaces?.map((entry) => entry.protocolVersion), ["1.0", "0.3"]);
  expectSdkRun(run, "fx-desk-sdk-v1");
});
