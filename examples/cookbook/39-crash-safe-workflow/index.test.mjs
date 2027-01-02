// Keyless test for cookbook 39. Run: node --test examples/cookbook/39-crash-safe-workflow/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry } from "@omega/core";
import { readJsonLines, tempDir } from "../_shared/fixtures.mjs";
import {
  ORDER,
  checkpointSaver,
  createModel,
  createRunner,
  createTools,
  crashDuringCourierBooking,
  orderWorkflow,
  readEffects,
  readSavedCheckpoint,
  resumeFromDisk,
  writerSpec
} from "./index.mjs";
import { envShowingWarnings, unexplainedWarnings } from "../_shared/warnings.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const count = (dir, system) => readEffects(dir).filter((e) => e.system === system).length;

// The crash and the resume share one directory and run in order.
const dir = tempDir("omega-cookbook-39-test-");
let crash;
before(async () => {
  crash = await crashDuringCourierBooking(dir);
});

test("the SIGKILL lands in book_courier, after the checkpoint that records the charge", () => {
  assert.deepEqual(crash, { code: null, signal: "SIGKILL" });
  // One checkpoint per finished superstep reached the disk before the kill.
  assert.deepEqual(readJsonLines(join(dir, "checkpoints.jsonl")), [
    { phase: "after_superstep", superstep: 0, next: ["check_stock"] },
    { phase: "after_superstep", superstep: 1, next: ["charge_card"] },
    { phase: "after_superstep", superstep: 2, next: ["book_courier"] }
  ]);
  const { checkpoint } = readSavedCheckpoint(dir);
  assert.deepEqual(checkpoint.completedNodeIds, ["input", "check_stock", "charge_card"]);
  assert.deepEqual(checkpoint.state.nodes.charge_card.content, { chargeId: "ch_7001", amountUsd: 249 });
  assert.equal(checkpoint.state.steps.find((s) => s.nodeId === "check_stock").attempts, 2);
  assert.equal(existsSync(join(dir, "checkpoint.json.tmp")), false);

  assert.equal(count(dir, "warehouse"), 2, "the flaky warehouse was called twice: one failure, one retry");
  assert.equal(count(dir, "bank"), 1);
  assert.equal(count(dir, "courier"), 1);
});

test("resuming from the saved checkpoint runs only what was left, and the card is charged once", async () => {
  const saved = readSavedCheckpoint(dir);
  const model = createModel();
  const resumed = await resumeFromDisk(dir, { model });

  assert.equal(resumed.status, "succeeded");
  assert.notEqual(resumed.id, saved.workflowRunId, "a resume is a new workflow run");
  assert.deepEqual(
    resumed.steps.filter((s) => s.superstep > saved.checkpoint.superstep).map((s) => [s.nodeId, s.superstep]),
    [["book_courier", 3], ["confirm", 4], ["final", 5]]
  );
  // The steps from before the crash come back from the checkpoint, unchanged.
  assert.deepEqual(resumed.steps.slice(0, 3).map((s) => s.nodeId), ["input", "check_stock", "charge_card"]);

  assert.equal(count(dir, "warehouse"), 2, "check_stock did not run again");
  assert.equal(count(dir, "bank"), 1, "charge_card did not run again");
  const bookings = readEffects(dir).filter((e) => e.system === "courier");
  assert.equal(bookings.length, 2, "book_courier was in flight at the kill, so it runs again");
  assert.deepEqual([...new Set(bookings.map((b) => b.idempotencyKey))], ["book-7001"]);

  // The agent saw the charge restored from the checkpoint and the tracking id from the resumed node.
  assert.equal(model.calls, 1);
  // Its spec lists tools: [], so it was offered none of the three tools the runner's registry holds.
  assert.deepEqual(model.requests[0].tools ?? [], []);
  const shown = model.requests[0].messages.findLast((m) => m.role === "user").content;
  assert.equal(shown, "Write the confirmation for Ada: order 7001, charged $249 (ch_7001), courier tracking trk_7001.");
  assert.equal(resumed.output, "Hi Ada, order 7001 is confirmed. We charged $249 (ch_7001) and your courier tracking number is trk_7001.");
  assert.equal(readSavedCheckpoint(dir).checkpoint.phase, "finished");
});

test("a flaky warehouse is retried inside the run, with one retrying event", async () => {
  const runDir = tempDir("omega-cookbook-39-retry-");
  const events = [];
  const save = checkpointSaver(runDir);
  const model = createModel();
  const runner = createRunner(runDir, { model, onEvent: (event) => { events.push(event); save(event); } });
  const run = await runner.run(orderWorkflow(model), { input: ORDER });

  assert.equal(run.status, "succeeded");
  assert.equal(run.steps.find((s) => s.nodeId === "check_stock").attempts, 2);
  const retrying = events.filter((e) => e.kind === "workflow.step.retrying");
  assert.equal(retrying.length, 1);
  assert.equal(retrying[0].nodeId, "check_stock");
  assert.equal(retrying[0].error, "warehouse API returned 503");
  assert.deepEqual(readEffects(runDir).map((e) => e.system), ["warehouse", "warehouse", "bank", "courier"]);
});

test("the confirmation writer is offered no tools; with no tools key it would be offered all three", async () => {
  const offered = (model) => model.requests.map((request) => (request.tools ?? []).map((item) => item.name).sort());
  const model = createModel();
  const run = await createRunner(tempDir("omega-cookbook-39-tools-"), { model, warehouse: "up" }).run(orderWorkflow(model), { input: ORDER });
  assert.equal(run.status, "succeeded");
  assert.deepEqual(offered(model), [[]]);

  // The same writer without the tools key, on a runtime holding the same three tools: every one is offered.
  const open = createModel();
  const tools = new ToolRegistry();
  for (const definition of createTools(tempDir("omega-cookbook-39-open-"), { warehouse: "up" })) tools.register(definition);
  const { tools: _closed, ...openWriter } = writerSpec(open);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(open) });
  const openRun = await new AgentWorkflowRunner({ runtime, agents: [openWriter] }).run(orderWorkflow(open), { input: ORDER });
  assert.equal(openRun.status, "succeeded");
  assert.deepEqual(offered(open), [["book_courier", "charge_card", "check_stock"]]);
});

test("a run that failed resumes from its failed checkpoint and re-runs only the failed node", async () => {
  const runDir = tempDir("omega-cookbook-39-failed-");
  const model = createModel();
  const failed = await createRunner(runDir, { model, warehouse: "down" }).run(orderWorkflow(model), { input: ORDER });
  assert.equal(failed.status, "failed");
  assert.deepEqual(failed.output, { error: "warehouse API returned 503" });
  assert.equal(failed.steps.find((s) => s.nodeId === "check_stock").attempts, 3);
  const { checkpoint } = readSavedCheckpoint(runDir);
  assert.equal(checkpoint.phase, "failed");
  assert.deepEqual(checkpoint.nextNodeIds, []);
  assert.equal(count(runDir, "bank"), 0);

  // The warehouse is back: resuming re-runs check_stock and carries on.
  const resumed = await resumeFromDisk(runDir, { model, warehouse: "up" });
  assert.equal(resumed.status, "succeeded");
  assert.deepEqual(resumed.steps.filter((s) => s.superstep > checkpoint.superstep).map((s) => s.nodeId), ["check_stock", "charge_card", "book_courier", "confirm", "final"]);
  assert.equal(count(runDir, "warehouse"), 4);
  assert.equal(count(runDir, "bank"), 1);
});

test("if the saver throws, the run fails at that checkpoint instead of carrying on unsaved", async () => {
  const runDir = tempDir("omega-cookbook-39-diskfull-");
  const model = createModel();
  const save = checkpointSaver(runDir);
  const onEvent = (event) => {
    if (event.kind === "workflow.checkpointed" && event.checkpoint.superstep === 1) throw new Error("ENOSPC: no space left on device");
    save(event);
  };
  const run = await createRunner(runDir, { model, onEvent }).run(orderWorkflow(model), { input: ORDER });
  assert.equal(run.status, "failed");
  assert.deepEqual(run.output, { error: "ENOSPC: no space left on device" });
  assert.equal(count(runDir, "bank"), 0, "nothing after the unsaved checkpoint ran");
  assert.equal(model.calls, 0);
});

test("node examples/cookbook/39-crash-safe-workflow/index.mjs prints the crash and the resume", () => {
  const env = envShowingWarnings(); // what a reader sees: run-all.mjs sets NODE_NO_WARNINGS
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(unexplainedWarnings(run.stderr, new URL("./README.md", import.meta.url)), [], "README.md names every warning the run prints on stderr");
  assert.match(run.stdout, /^crash: workflow child killed by SIGKILL during book_courier$/m);
  assert.match(run.stdout, /^saved checkpoint: after_superstep at superstep 2, completed \[input, check_stock, charge_card\], next \[book_courier\]$/m);
  assert.match(run.stdout, /^resumed: succeeded; ran after the resume: book_courier, confirm, final$/m);
  assert.match(run.stdout, /^check_stock took 2 attempts before the crash; warehouse calls 2, bank charges 1, courier bookings 2$/m);
});

test("the Windows PowerShell walkthrough resumes without repeating the charge", { skip: process.platform !== "win32" }, () => {
  const readme = readFileSync(new URL("./README.md", import.meta.url), "utf8");
  const block = /^### Stop the worker yourself on Windows\r?$[\s\S]*?^```powershell\r?\n([\s\S]*?)^```/m.exec(readme);
  assert.ok(block, "README includes the Windows walkthrough");
  const directory = tempDir("omega cookbook 39 powershell ");
  const script = join(directory, "walkthrough.ps1");
  writeFileSync(script, `$ErrorActionPreference = 'Stop'\n${block[1]}\nexit $LASTEXITCODE\n`);
  const env = { ...envShowingWarnings(), TEMP: directory, TMP: directory };
  delete env.OMEGA_LIVE_MODEL;
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync("pwsh.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", script], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    env,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^book_courier$/m);
  assert.match(run.stdout, /^succeeded bank charges: 1 courier calls: 2$/m);
});
