// The durable-runs page, live: a run submitted by one process and run by a worker in another, on a
// real model, through a real file store. It checks what the page promises: submit calls no model
// and only writes the store; a worker in a different process claims the queued run, calls the
// model and records the result; and a third process reads the finished run back from the store.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/orchestration/durable-runs/durable-runs.live.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DurableRunController, DurableRunWorker, FileDurableRunStore, createOmega } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel();

// Run a short ES module in a fresh Node process, so nothing is shared with this one but the store file.
function inChildProcess(source: string, ...args: string[]): string {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, ...args], { encoding: "utf8", cwd: import.meta.dirname });
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.trim();
}

const SUBMIT = `
import { DurableRunController, FileDurableRunStore, createOmega } from "@omega/core";
const [storePath, model] = process.argv.slice(1);
const controller = new DurableRunController({ runtime: createOmega().runtime, store: new FileDurableRunStore(storePath) });
const triage = { id: "ticket-triage", name: "Ticket triage", model, tools: [],
  instructions: "Reply with the ticket's category and urgency in one sentence." };
const queued = await controller.submit(triage, { input: "Ticket 102: I was charged twice for one order." });
console.log(queued.id + " " + queued.status);
`;

const READ = `
import { FileDurableRunStore } from "@omega/core";
const [storePath, runId] = process.argv.slice(1);
const run = await new FileDurableRunStore(storePath).get(runId);
console.log(run.status);
`;

test("a run submitted in one process is run by a worker in another, on a real model", { skip: live.skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-durable-live-"));
  const storePath = join(dir, "runs.json");
  try {
    const [runId, submittedStatus] = inChildProcess(SUBMIT, storePath, live.id!).split(" ");
    assert.equal(submittedStatus, "queued");

    const controller = new DurableRunController({
      runtime: createOmega({ providers: [live.provider!] }).runtime,
      store: new FileDurableRunStore(storePath)
    });
    const result = await new DurableRunWorker({ controller, workerId: "worker-1" }).run();
    const finishedStatus = inChildProcess(READ, storePath, runId!);

    const answer = liveText(result.runs[0]?.output?.content ?? "");
    liveLog(`model: ${live.label}`);
    liveLog(`child process submitted ${runId}: ${submittedStatus}`);
    liveLog(`worker: ${result.runs.map((run) => run.status).join(", ")}: ${answer}`);
    liveLog(`${result.workerId} ran ${result.dispatched}, then stopped: ${result.stoppedReason}`);
    liveLog(`another child process reads ${runId}: ${finishedStatus}`);
    assert.equal(result.dispatched, 1);
    assert.equal(result.runs[0]?.id, runId);
    assert.equal(result.runs[0]?.status, "succeeded");
    assert.match(answer, /billing|charge|payment/i);
    assert.equal(finishedStatus, "succeeded");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
