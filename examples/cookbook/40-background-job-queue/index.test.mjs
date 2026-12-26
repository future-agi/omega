// Keyless test for cookbook 40. Run: node --test examples/cookbook/40-background-job-queue/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { DurableRunController, InMemoryDurableRunStore, OmegaRuntime, ProviderRegistry } from "@omega/core";
import { RUN_STORE, TICKETS, createModel, createProject, omega, readRuns, runJobQueue } from "./index.mjs";
import { envShowingWarnings, unexplainedWarnings } from "../_shared/warnings.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

let model;
let summary;
before(async () => {
  model = createModel();
  summary = await runJobQueue({ model });
});

test("every queued ticket runs exactly once across three concurrent workers", () => {
  const { queued, pool, afterPool } = summary;
  assert.equal(queued.length, TICKETS.length);
  assert.deepEqual([...new Set(queued.map((run) => run.status))], ["queued"]);

  assert.deepEqual(pool.map((worker) => worker.status), [0, 0, 0]);
  assert.deepEqual(pool.map((worker) => worker.worker.stoppedReason), ["idle-timeout", "idle-timeout", "idle-timeout"]);
  const drained = pool.flatMap((worker) => worker.worker.runs.map((run) => run.id));
  assert.equal(pool.reduce((sum, worker) => sum + worker.worker.dispatched, 0), TICKETS.length);
  assert.equal(drained.length, TICKETS.length, "no run was dispatched twice");
  assert.deepEqual(new Set(drained), new Set(queued.map((run) => run.id)), "every queued run was dispatched");

  // The store agrees: every run succeeded, answered its own ticket, and names the worker that ran it.
  assert.equal(afterPool.length, TICKETS.length);
  const ranBy = new Map(pool.flatMap((worker) => worker.worker.runs.map((run) => [run.id, worker.worker.workerId])));
  for (const run of afterPool) {
    assert.equal(run.status, "succeeded");
    assert.equal(run.output.content, `Echo: ${run.input.input}`);
    assert.equal(run.metadata.assignedWorkerId, ranBy.get(run.id));
  }
  assert.deepEqual(afterPool.map((run) => run.input.input).sort(), [...TICKETS].sort());
});

test("a killed worker's run stays running until a worker opts in to recovery, which runs it again from the start", () => {
  const { killed, afterKill, withoutFlag, recovered, final, modelRequests } = summary.drill;
  assert.equal(killed.signal, "SIGKILL");
  assert.equal(afterKill.status, "running");
  assert.equal(afterKill.metadata.assignedWorkerId, "worker-a");

  assert.equal(withoutFlag.status, 0);
  assert.equal(withoutFlag.worker.dispatched, 0);
  assert.equal(withoutFlag.exit.reason, "No run was available to drain.");

  assert.equal(recovered.status, 0);
  assert.equal(recovered.worker.dispatched, 1);
  assert.equal(final.status, "succeeded");
  assert.equal(final.output.content, "Approve the refund for order 88: it was charged twice.");
  assert.equal(final.metadata.assignedWorkerId, "worker-c");
  assert.equal(final.metadata.recoveredByWorkerId, "worker-c");
  assert.deepEqual(final.checkpoints.map((c) => c.reason), ["Recovered stale running job for redispatch."]);
  assert.equal(modelRequests, 2, "the model was called again: recovery re-runs the whole run");
});

test("the in-process worker runs a queued run with your own tool and model", () => {
  const { submitted, result } = summary.inProcess;
  assert.equal(submitted.status, "queued");
  assert.equal(result.dispatched, 1);
  assert.equal(result.stoppedReason, "idle-timeout");
  const [run] = result.runs;
  assert.equal(run.id, submitted.id);
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.output.toolResults.map((r) => [r.name, r.ok, r.content]), [
    ["lookup_order", true, { orderId: "88", charges: 2, amountUsd: 42, delivered: true }]
  ]);
  assert.equal(run.output.content, "Order 88 was charged 2 times for $42: refund one charge. Urgency: high.");

  assert.equal(model.calls, 2);
  assert.deepEqual(model.requests[0].tools.map((t) => t.name), ["lookup_order"]);
  assert.equal(model.requests[0].messages.findLast((m) => m.role === "user").content, "Ticket 107: order 88 shows two charges.");
  assert.equal(model.requests[1].toolChoice, "none", "maxTurns: 1 turns tools off for the answer");
});

test("on an empty queue a worker exits 0, or 1 with --fail-on-idle", async () => {
  const dir = createProject();
  const idle = await omega(dir, ["worker", "--run-store", RUN_STORE, "--json"]);
  assert.equal(idle.status, 0);
  assert.equal(idle.json.worker.stoppedReason, "idle");
  const strict = await omega(dir, ["worker", "--run-store", RUN_STORE, "--fail-on-idle", "--json"]);
  assert.equal(strict.status, 1);
  assert.equal(strict.json.exit.reason, "No run was available to drain (--fail-on-idle).");
});

test("a run whose model the worker does not serve stays queued, and the worker exits 2", async () => {
  const dir = createProject();
  const queued = await omega(dir, ["run", "--spec", "refund.agent.json", "--input", "Refund order 90.", "--durable", "--queued", "--run-store", RUN_STORE, "--json"]);
  const drained = await omega(dir, ["worker", "--run-store", RUN_STORE, "--json"]);
  assert.equal(drained.status, 2);
  assert.deepEqual(drained.json.exit.waitingRunIds, [queued.json.run.id]);
  const [run] = await readRuns(dir);
  assert.equal(run.status, "queued");
});

test("pause on a run a worker is running records a request, waitForInput refuses it, and the run still finishes", async () => {
  // A model that holds its answer until the test lets it go, so the run is observably "running".
  let started;
  let release;
  const running = new Promise((resolveStarted) => (started = resolveStarted));
  const gate = new Promise((resolveGate) => (release = resolveGate));
  const model = { id: "held", supports: ["text"], generate: async () => (started(), await gate, { content: "Refund approved." }) };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), maxTurns: 1 });
  const controller = new DurableRunController({ runtime, store: new InMemoryDurableRunStore() });
  const queued = await controller.submit({ id: "order-triage", name: "Order triage", instructions: "Answer.", model: model.id }, { input: "Ticket 108" });
  const dispatched = controller.dispatch(queued.id);
  await running;

  // A plain agent run has no journaled step to stop at, so the pause request goes unused.
  const requested = await controller.pause(queued.id);
  assert.equal(requested.status, "running");
  assert.equal(requested.metadata.pauseRequest.reason, "Paused by operator.");
  const refusal = `Durable run ${queued.id} is running; wait-for-input applies to queued runs. Pause it, cancel it or wait for it to finish.`;
  await assert.rejects(controller.waitForInput(queued.id), { message: refusal });
  release();
  const record = await dispatched;
  assert.equal(record.status, "succeeded");
  assert.equal(record.output.content, "Refund approved.");
});

test("node examples/cookbook/40-background-job-queue/index.mjs prints the queue, the drill and the in-process run", () => {
  const env = envShowingWarnings(); // what a reader sees: run-all.mjs sets NODE_NO_WARNINGS
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(unexplainedWarnings(run.stderr, new URL("./README.md", import.meta.url)), [], "README.md names every warning the run prints on stderr");
  assert.match(run.stdout, /^3 workers drained 6 runs, 6 distinct; worker exit codes 0,0,0; stopped: idle-timeout$/m);
  assert.match(run.stdout, /^store: 6 of 6 succeeded; every run answered its own ticket: yes$/m);
  assert.match(run.stdout, /^drill: worker-a killed by SIGKILL mid model call; run left running \(assigned to worker-a\)$/m);
  assert.match(run.stdout, /model requests for this one run: 2$/m);
  assert.match(run.stdout, /^in-process worker: succeeded; tools called: lookup_order; answer: Order 88 was charged 2 times/m);
});
