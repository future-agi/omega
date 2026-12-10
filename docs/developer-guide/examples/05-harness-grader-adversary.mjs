// 5 · Harness — an agent is one function, and a substring grader is gameable.
//   node docs/developer-guide/examples/05-harness-grader-adversary.mjs
//
// Expected: the agent that only REPEATS THE GOAL scores 3/3, because the goal text contains the
// expected substring. That is the point of the example.
//
// @omega/agent-harness is not linked at the repository root, so this file imports its build output by
// path. In a project that depends on the package, the import is `from "@omega/agent-harness"`.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSmokeAdapter, runBench, scoreRun } from "../../../packages/agent-harness/dist/index.js";

// An agent is one function: (task) => Promise<AgentTaskResult>. Return every field of the result:
// scoreRun reads artifacts, startedAtMs and endedAtMs.
const answer = (task, output) => {
  const now = Date.now();
  return {
    taskId: task.taskId, status: "completed", output,
    turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0,
    artifacts: [], startedAtMs: now, endedAtMs: now
  };
};
const agents = {
  "echoes-the-goal": async (task) => answer(task, `I was asked: ${task.goal}`),
  "says-nothing": async (task) => answer(task, ""),
  "wrong-answer": async (task) => answer(task, "banana")
};

const OUT = mkdtempSync(join(tmpdir(), "omega-bench-"));
const config = (name, limit = 3) => ({ benchId: "smoke", profileId: "guide-example", model: "no-model", outDir: join(OUT, name), limit });
try {
  const passed = {};
  for (const [name, agent] of Object.entries(agents)) {
    const run = await runBench(createSmokeAdapter(), agent, config(name));
    const { rollup } = await scoreRun(run);
    passed[name] = rollup.passed;
    console.log(`${name.padEnd(18)} ${rollup.passed}/${rollup.trials} passed  ` +
      run.attempts.map((a) => `${a.taskId}=${a.score.pass ? "Y" : "n"}`).join(" "));
  }
  assert.deepEqual(passed, { "echoes-the-goal": 3, "says-nothing": 0, "wrong-answer": 0 });

  // Read the attempt record runBench wrote to disk, not the summary line.
  const [first] = readFileSync(join(OUT, "echoes-the-goal", "attempts.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const { pass, grader, details } = first.score;
  console.log("attempt record   ->", JSON.stringify({ taskId: first.taskId, output: first.result.output, score: { pass, grader, details } }));

  // Leave out artifacts/startedAtMs/endedAtMs: runBench still grades the attempts, scoreRun throws.
  const partial = async (task) => ({ taskId: task.taskId, status: "completed", output: "PONG", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0 });
  const partialRun = await runBench(createSmokeAdapter(), partial, config("partial", 2));
  let scoreError;
  try {
    await scoreRun(partialRun);
  } catch (error) {
    scoreError = error;
  }
  assert.ok(scoreError instanceof RangeError);
  console.log("incomplete result-> runBench graded", partialRun.attempts.length, "attempts; scoreRun threw", `${scoreError.name}: ${scoreError.message}`);

  // An adapter declares what the host needs in `requires`. runBench checks it ONLY through the
  // `checkRequirement` probe you pass it; with no probe, every requirement counts as present.
  const needsDocker = { ...createSmokeAdapter(), id: "smoke-in-docker", requires: ["docker"] };
  const noDocker = async (requirement) => requirement !== "docker";
  const probed = await runBench(needsDocker, agents["says-nothing"], config("probed"), { checkRequirement: noDocker });
  const unprobed = await runBench(needsDocker, agents["says-nothing"], config("unprobed"));
  assert.deepEqual([probed.attempts.length, probed.skipped.length], [0, 3]);
  assert.deepEqual([unprobed.attempts.length, unprobed.skipped.length], [3, 0]);
  console.log("with a probe     -> attempts", probed.attempts.length, "| skipped", probed.skipped.length, `(${probed.skipped[0].reason})`);
  console.log("without a probe  -> attempts", unprobed.attempts.length, "| skipped", unprobed.skipped.length);
} finally {
  rmSync(OUT, { recursive: true, force: true });
}
