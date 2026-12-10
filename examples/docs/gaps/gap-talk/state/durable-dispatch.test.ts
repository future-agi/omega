// Durable society dispatch across a real crash: the society process is killed while it holds a lease;
// the queue file keeps the finished subtask done, with its artifact, and the in-flight one leased. A second
// run with `resume: true` reuses the finished subtask's artifact and runs only the rest; without `resume`,
// a finished subtask gets no lease and is never run again.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createMockDecompositionProvider, createWorkQueue, runSociety } from "@omega/core";
import { CANDIDATES, GOAL, PLAN } from "./durable-crash-worker.ts";
import { main } from "./durable-dispatch.ts";

export const EXPECTED = [
  "society process: killed by SIGKILL",
  "queue file: enqueued key-rotation/list-keys, leased key-rotation/list-keys, lease_renewed key-rotation/list-keys, " +
    "completed key-rotation/list-keys, enqueued key-rotation/rotate-keys, leased key-rotation/rotate-keys",
  "resumed from the file: list-keys",
  "ran again: rotate-keys",
  "status: completed",
  "states: key-rotation/list-keys=done, key-rotation/rotate-keys=done"
];

/** Run the society in its own process and kill it while it holds the lease on rotate-keys. */
function crash(): string {
  const queueFilePath = join(mkdtempSync(join(tmpdir(), "omega-society-")), "queue.jsonl");
  const worker = fileURLToPath(new URL("./durable-crash-worker.ts", import.meta.url));
  const killed = spawnSync(process.execPath, ["--import", "tsx", worker, queueFilePath]);
  assert.equal(killed.signal, "SIGKILL");
  return queueFilePath;
}

test("a killed society resumes from its queue file: the finished subtask is reused, the rest runs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { resumed, ran } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(ran, ["rotate-keys"]);
  assert.equal(resumed.mergedArtifact.includes("keys: billing-live"), true, "the recorded artifact is the output");
  assert.equal(resumed.mergedArtifact.includes("rotated after reading: the key list"), true, "the dependent received it");
  assert.deepEqual([resumed.durableDispatch?.resumed, resumed.durableDispatch?.leased, resumed.durableDispatch?.completed], [1, 1, 1]);
});

test("without resume, a re-run never runs the finished subtask again: it gets no lease and fails", async () => {
  const queueFilePath = crash();
  const ran: string[] = [];
  const rerun = await runSociety(GOAL, CANDIDATES, { societyId: "key-rotation" }, {
    decompositionProvider: createMockDecompositionProvider(PLAN),
    maxPeerRounds: 0,
    clock: () => Date.now() + 60_000,
    durableDispatch: { enabled: true, queueFilePath },
    workerExecutor: async ({ subtaskId }) => { ran.push(subtaskId); return `done ${subtaskId}`; }
  });
  assert.deepEqual(ran, []);
  assert.equal(rerun.status, "failed");
  assert.match(rerun.durableDispatch?.errors[0] ?? "", /durable lease not granted for list-keys: the queue log shows it completed/);
  assert.equal(rerun.durableDispatch?.leased, 0);
});

test("the completed item records its artifact and the artifact's SHA-256 digest", async () => {
  const queueFilePath = crash();
  const done = createWorkQueue({ filePath: queueFilePath }).list({ state: "done" });
  assert.deepEqual(done.map((item) => item.payload["workItemId"]), ["key-rotation/list-keys"]);
  assert.equal(done[0]?.result?.["artifact"], "keys: billing-live (checkout, invoices), billing-test (staging)");
  assert.match(String(done[0]?.result?.["artifactSha256"]), /^[0-9a-f]{64}$/);
  assert.equal(done[0]?.idempotencyKey, "society:key-rotation:key-rotation/list-keys");
});

test("a queue file that cannot be written fails every subtask unrun, with the reason", async () => {
  const ran: string[] = [];
  const run = await runSociety("Rotate keys", CANDIDATES, { societyId: "bad-path" }, {
    decompositionProvider: createMockDecompositionProvider(PLAN),
    maxPeerRounds: 0,
    durableDispatch: { enabled: true, queueFilePath: "/dev/null/queue.jsonl" },
    workerExecutor: async ({ subtaskId }) => { ran.push(subtaskId); return "ok"; }
  });
  assert.deepEqual(ran, []);
  assert.equal(run.status, "failed");
  assert.equal(run.durableDispatch?.submitted, 0);
  assert.match(run.durableDispatch?.errors[0] ?? "", /^produce list-keys: /);
});
