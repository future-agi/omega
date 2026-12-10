// What each AgentTaskInput field does to one benchmark-agent attempt.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scriptedModel } from "./scripted-model.ts";
import { main } from "./task.ts";

async function run() {
  const root = mkdtempSync(join(tmpdir(), "omega-docs-agent-task-"));
  const model = scriptedModel();
  const result = await main(model, root);
  return { root, model, ...result };
}

test("the task runs in its workdir, seeded first; seeded files are not listed as artifacts", async (t) => {
  const { root, done } = await run();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual([done.taskId, done.status, done.output], ["greet-1", "completed", "Done."]);
  assert.equal(readFileSync(join(root, "greet-1", "out.txt"), "utf8"), "hi");
  assert.equal(readFileSync(join(root, "greet-1", "README.md"), "utf8"), "Greet in lower case.");
  assert.deepEqual(done.artifacts, [{ path: "out.txt" }]);
});

test("the goal is the user message; allowedTools is every tool the model is offered", async (t) => {
  const { root, model } = await run();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = model.requests[0]!;
  assert.ok(JSON.stringify(first.messages).includes("Write hi to out.txt."));
  assert.deepEqual(first.tools.map((tool) => tool.name).sort(), ["file_read", "file_write"]);
});

test("metadata.traceFile writes the run's trace there, and sessionId is the run's session", async (t) => {
  const { root } = await run();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const traceFile = join(root, "greet-1.jsonl");
  assert.equal(existsSync(traceFile), true);
  const events = readFileSync(traceFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const started = events.find((event) => event.kind === "run.started");
  assert.equal(started?.data?.sessionId, "ticket-4521");
});

test("maxTurns caps this task; a model that never answers ends it budget_exhausted", async (t) => {
  const { root, capped } = await run();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Two turns of tool calls, then a turn that must answer; the model calls a tool instead.
  assert.equal(capped.status, "budget_exhausted");
  assert.equal(capped.error, "The model called a tool during the required final-response turn 3.");
});

test("an unknown allowed tool fails the attempt before any model call", async (t) => {
  const { root, unknownTool, model } = await run();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(unknownTool.status, "failed");
  assert.match(unknownTool.error ?? "", /^composition failed: .*teleport/);
  assert.equal(unknownTool.turns, 0);
  assert.ok(model.requests.every((request) => !JSON.stringify(request.messages).includes("teleport")));
});

test("an aborted signal marks the attempt canceled and stops the run before any model call", async (t) => {
  const { root, model, stopped } = await run();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual([stopped.status, stopped.error], ["canceled", "aborted: operator stop"]);
  // The runtime receives the signal with or without a spend budget, so an already-aborted run never starts.
  assert.deepEqual([stopped.output, stopped.turns], ["", 0]);
  assert.equal(model.requests.some((request) => JSON.stringify(request.messages).includes("Say ok.")), false);
});
