// What each BenchRunConfig field changes about the run.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scoreRun } from "@omega/agent-harness";
import { fromFile, main, timeout } from "./selection-and-trials.ts";

const remove = (...dirs: string[]) => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
};

test("taskIds and trials, then limit", async (t) => {
  const { picked, firstTwo } = await main();
  t.after(() => remove(picked.config.outDir, firstTwo.config.outDir));
  // Three trials of each picked task, in task order; every attempt is labelled with the config.
  assert.deepEqual(picked.attempts.map((a) => [a.taskId, a.trialIndex]), [
    ["answer-pong", 0], ["answer-pong", 1], ["answer-pong", 2],
    ["math-direct", 0], ["math-direct", 1], ["math-direct", 2]
  ]);
  assert.ok(picked.attempts.every((a) => a.benchId === "smoke" && a.profileId === "guesser" && a.model === "none"));
  assert.match(picked.runId, /^smoke-\d{4}-/);
  // "42" is not 27 * 14: answer-pong passes every trial, math-direct none.
  const scored = await scoreRun(picked);
  assert.deepEqual(scored.rollup.perTask.map((t) => [t.taskId, t.trials, t.passed]), [["answer-pong", 3, 3], ["math-direct", 3, 0]]);
  assert.equal(scored.rollup.passRate, 0.5);
  // run.json keeps the config the run was made with.
  const saved = JSON.parse(readFileSync(join(picked.config.outDir, "run.json"), "utf8"));
  assert.equal(saved.config.trials, 3);

  // limit keeps the first tasks the adapter lists, when taskIds is absent.
  assert.deepEqual(firstTwo.attempts.map((a) => a.taskId), ["executed-cat", "answer-pong"]);
});

test("timeoutMs aborts the agent's signal, and the grader still runs", async (t) => {
  const run = await timeout();
  t.after(() => remove(run.config.outDir));
  const [attempt] = run.attempts;
  assert.equal(attempt!.result.status, "canceled");
  assert.match(attempt!.result.error ?? "", /bench timeout after 50ms/);
  assert.deepEqual([attempt!.score.pass, attempt!.score.grader], [false, "smoke-output-contains"]);
});

test("datasetPath: the toolcall bench runs the tasks in your file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-bench-dataset-"));
  t.after(() => remove(dir));
  const run = await fromFile(dir);
  // The two tasks come from the file, not from the bench's bundled set.
  assert.deepEqual(run.attempts.map((a) => a.taskId), ["no-refund-needed", "refund-a-100"]);
  assert.equal(run.config.datasetPath, join(dir, "tasks.jsonl"));
  // An agent that answers without a tool call passes the task that expects none, and fails the other.
  assert.deepEqual(run.attempts.map((a) => a.score.pass), [true, false]);
});
