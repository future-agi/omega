// What a custom BenchAdapter's pieces do in a run: the grader's reason and partial credit, the infra
// skip of a prepare that throws, cleanup, and a task-level timeout.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scoreRun } from "@omega/agent-harness";
import { createFileBench, main, taskTimeout } from "./file-bench.ts";

test("a failed grade carries its reason, and partial credit shows in the score", async (t) => {
  const outDir = mkdtempSync(join(tmpdir(), "omega-docs-bench-adapter-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const run = await main(outDir);
  const [greeting, csv] = run.attempts;
  assert.deepEqual([greeting!.taskId, greeting!.score.pass, greeting!.score.score], ["greeting", true, 1]);
  assert.equal(greeting!.score.reason, undefined);
  assert.deepEqual([csv!.taskId, csv!.score.pass, csv!.score.score], ["csv", false, 0.5]);
  assert.equal(csv!.score.reason, "1/2 lines in people.csv");
  assert.deepEqual(csv!.score.details, { got: ["name,age"] });
  // score.grader names the grader on every attempt, and the adapter's category is recorded.
  assert.ok(run.attempts.every((a) => a.score.grader === "file-lines" && a.category === "coding"));
  // The pass rate counts passes only; the per-task mean uses the graded score.
  const { rollup } = await scoreRun(run);
  assert.equal(rollup.passRate, 0.5);
  assert.deepEqual(rollup.perTask.map((task) => [task.taskId, task.meanScore]), [["greeting", 1], ["csv", 0.5]]);
});

test("a prepare that throws is an infra skip, not a failed attempt", async (t) => {
  const outDir = mkdtempSync(join(tmpdir(), "omega-docs-bench-adapter-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  const run = await main(outDir);
  assert.deepEqual(run.skipped, [{ taskId: "copy", reason: "prepare failed (infra)" }]);
  assert.equal(run.attempts.some((a) => a.taskId === "copy"), false);
  const { rollup } = await scoreRun(run);
  assert.deepEqual([rollup.trials, rollup.infraSkipped], [2, 1]);
  // The attempts file has one line per attempt that ran.
  assert.equal(readFileSync(join(outDir, "attempts.jsonl"), "utf8").trim().split("\n").length, 2);
});

test("cleanup runs after grading, and listTasks honours taskIds and limit", async (t) => {
  const outDir = mkdtempSync(join(tmpdir(), "omega-docs-bench-adapter-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  await main(outDir);
  assert.equal(existsSync(join(outDir, "work", "greeting-t0", "workspace")), false);
  assert.equal(existsSync(join(outDir, "work", "greeting-t0")), true);
  const bench = createFileBench(outDir);
  assert.deepEqual((await bench.listTasks({ taskIds: ["csv"] })).map((task) => task.id), ["csv"]);
  assert.deepEqual((await bench.listTasks({ limit: 1 })).map((task) => task.id), ["greeting"]);
});

test("a task's own timeoutMs wins over the run's", async (t) => {
  const run = await taskTimeout();
  t.after(() => rmSync(run.config.outDir, { recursive: true, force: true }));
  const [attempt] = run.attempts;
  assert.equal(attempt!.result.status, "canceled");
  assert.match(attempt!.result.error ?? "", /bench timeout after 50ms/);
});
