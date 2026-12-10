// "Resume after a crash": a real SIGKILL mid-run, then a resume in this process that runs only what
// was left; plus the saver's contract and resuming a run that failed instead of crashing.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AgentWorkflowRunner, FileWorkflowRunStore, createOmega, workflowRunCheckpoint, type AgentWorkflowCheckpoint } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { tempDir } from "../plumbing.ts";
import { CONFIRMATION, ORDER, crashDuringShipping, files, fixture } from "./check.ts";
import {
  bookCourier,
  chargeCard,
  fulfilment,
  main,
  orderRunner,
  reserveStock,
  resumeOrder,
  saveCheckpoints,
  startOrder,
  writer
} from "./order.ts";
import { serviceCalls, useServiceLog } from "./services.ts";

const services = (dir: string, service?: string) =>
  serviceCalls(files(dir).services).filter((call) => service === undefined || call.service === service);

test("steps 1-2: three tool steps and an agent offered no tools, one step per superstep", () => {
  assert.deepEqual(fulfilment.workflow.nodes.map((node) => node.id), ["input", "reserve", "charge", "ship", "confirm", "final"]);
  assert.deepEqual(writer.spec.tools, []);
  assert.deepEqual([reserveStock, chargeCard, bookCourier].map((t) => t.name), ["reserve_stock", "charge_card", "book_courier"]);
});

test("a SIGKILL during the courier call leaves the checkpoint taken after the charge on disk", async (t) => {
  const dir = tempDir("omega-howto-crash-test-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const crash = await crashDuringShipping(dir);
  assert.deepEqual(crash, { code: null, signal: "SIGKILL" });

  const saved = JSON.parse(readFileSync(files(dir).checkpoint, "utf8")) as AgentWorkflowCheckpoint;
  assert.equal(saved.phase, "after_superstep");
  assert.equal(saved.superstep, 2);
  assert.deepEqual(saved.completedNodeIds, ["input", "reserve", "charge"]);
  assert.deepEqual(saved.nextNodeIds, ["ship"]);
  assert.deepEqual((saved.state.nodes as Record<string, { content: unknown }>).charge!.content, { chargeId: "ch_7001", amountUsd: 249 });
  assert.equal(existsSync(`${files(dir).checkpoint}.tmp`), false, "the rename left no temp file behind");
  assert.deepEqual(services(dir).map((call) => call.service), ["warehouse", "bank", "courier"]);

  // Step 5: the resume runs only what was left, charges nothing again, and the store keeps the run.
  useServiceLog(files(dir).services);
  const { result: run, requests } = await withReplay(fixture, () => resumeOrder(files(dir).checkpoint, files(dir).store));
  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.steps.filter((step) => step.superstep > 2).map((step) => [step.nodeId, step.superstep]), [["ship", 3], ["confirm", 4], ["final", 5]]);
  assert.deepEqual(run.steps.slice(0, 3).map((step) => step.nodeId), ["input", "reserve", "charge"], "restored, not re-run");
  assert.equal(services(dir, "warehouse").length, 1);
  assert.equal(services(dir, "bank").length, 1);
  assert.deepEqual(services(dir, "courier").map((call) => call.idempotencyKey), ["book-7001", "book-7001"]);
  assert.equal(run.output, CONFIRMATION);
  // The agent was shown the charge restored from the checkpoint, and was offered no tools.
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.view.messages.at(-1)!.text, "Order 7001: charge ch_7001, tracking trk_7001.");
  assert.deepEqual(requests[0]!.view.tools, []);
  // The resume is a new run; its first checkpoint is the one it resumed from.
  assert.equal(run.checkpoints[0]!.id, saved.id);
  assert.equal(JSON.parse(readFileSync(files(dir).checkpoint, "utf8")).phase, "finished");

  const record = (await new FileWorkflowRunStore(files(dir).store).get(run.id))!;
  assert.equal(record.status, "succeeded");
  assert.throws(() => workflowRunCheckpoint(record, "latest"), /already succeeded; there is nothing to resume/);
});

test("step 3: the saver keeps only checkpoints, and the file always holds the newest", async (t) => {
  const dir = tempDir("omega-howto-crash-saver-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "checkpoint.json");
  const save = saveCheckpoints(file);
  await save({ kind: "workflow.started", timestamp: "", workflowId: "w", workflowRunId: "r", traceId: "t" });
  assert.equal(existsSync(file), false);
  useServiceLog(join(dir, "services.jsonl"));
  const phases: string[] = [];
  const runner = new AgentWorkflowRunner({
    runtime: createOmega({ tools: [reserveStock, chargeCard, bookCourier] }).runtime,
    agents: [{ ...writer.spec, model: "echo" }],
    onEvent: async (event) => {
      await save(event);
      if (event.kind === "workflow.checkpointed") phases.push(JSON.parse(readFileSync(file, "utf8")).phase);
    }
  });
  const run = await runner.run(fulfilment.workflow, { input: ORDER });
  assert.equal(run.status, "succeeded");
  assert.deepEqual(phases, ["after_superstep", "after_superstep", "after_superstep", "after_superstep", "after_superstep", "after_superstep", "finished"]);
});

test("a saver that throws fails the run at that checkpoint, before the next step runs", async (t) => {
  const dir = tempDir("omega-howto-crash-full-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  useServiceLog(files(dir).services);
  const runner = new AgentWorkflowRunner({
    runtime: createOmega({ tools: [reserveStock, chargeCard, bookCourier] }).runtime,
    agents: [writer.spec],
    onEvent: (event) => {
      if (event.kind === "workflow.checkpointed" && event.checkpoint!.superstep === 1) throw new Error("ENOSPC: no space left on device");
    }
  });
  const run = await runner.run(fulfilment.workflow, { input: ORDER });
  assert.equal(run.status, "failed");
  assert.deepEqual(run.output, { error: "ENOSPC: no space left on device" });
  assert.equal(services(dir, "bank").length, 0, "the charge never ran");
});

test("variation: a run that failed is in the store, and resumes from its latest checkpoint", async (t) => {
  const dir = tempDir("omega-howto-crash-failed-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { checkpoint, store } = files(dir);
  useServiceLog(files(dir).services, "fails");
  const failed = await startOrder(ORDER, checkpoint);
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.output, { error: "courier API returned 503" });
  const records = new FileWorkflowRunStore(store);
  const record = await records.save({ workflow: fulfilment.workflow, input: { input: ORDER }, run: failed });

  useServiceLog(files(dir).services, "answers");
  const latest = workflowRunCheckpoint(record, "latest");
  assert.equal(latest.phase, "failed", "latest is the failed checkpoint, whose ship step never completed");
  assert.deepEqual(latest.scheduledNodeIds.filter((id) => !latest.completedNodeIds.includes(id)), ["ship"]);
  const { result: resumed } = await withReplay(fixture, () =>
    orderRunner(checkpoint).resume(record.workflow, record.input, { checkpoint: latest }));
  assert.equal(resumed.status, "succeeded");
  assert.equal(services(dir, "bank").length, 1);
  assert.equal(services(dir, "courier").length, 2);
});

test("a checkpoint only resumes into a workflow that still has its steps", async (t) => {
  const dir = tempDir("omega-howto-crash-renamed-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  useServiceLog(files(dir).services, "fails");
  const failed = await startOrder(ORDER, files(dir).checkpoint);
  const checkpoint = failed.checkpoints.find((item) => item.nextNodeIds.includes("ship"))!;
  const renamed = {
    ...fulfilment.workflow,
    nodes: fulfilment.workflow.nodes.map((node) => (node.id === "ship" ? { ...node, id: "dispatch" } : node)),
    edges: fulfilment.workflow.edges.map((edge) => ({
      ...edge,
      source: edge.source === "ship" ? "dispatch" : edge.source,
      target: edge.target === "ship" ? "dispatch" : edge.target
    }))
  };
  await assert.rejects(orderRunner(files(dir).checkpoint).resume(renamed, { input: ORDER }, { checkpoint }),
    new RegExp(`^Error: Checkpoint ${checkpoint.id} references unknown workflow node: ship$`));
});

test("main runs a whole order when nothing crashes", async (t) => {
  const dir = tempDir("omega-howto-crash-main-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  useServiceLog(files(dir).services);
  const { result: run } = await withReplay(fixture, () => main(files(dir).checkpoint));
  assert.equal(run.status, "succeeded");
  assert.equal(run.output, CONFIRMATION);
});
