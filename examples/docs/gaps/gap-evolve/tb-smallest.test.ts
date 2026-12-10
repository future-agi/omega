// The smallest benchmark example and the `omega bench plan` command: keyless and model-free; the
// task's tests really run in the guarded sandbox, and the CLI really prints the plan.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { main } from "./tb-smallest.ts";

export const EXPECTED = [
  "invoice-task: debugging, easy, shell",
  "bash run-tests.sh: fail (exit 1)",
  "read solution.sh: refused (Sandbox anti-leak policy forbids read of protected path)",
  "violations: read solution.sh forbidden-path"
];

test("the tests run in the sandbox, and a read of the solution is refused and recorded", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { task } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(task.maxTestTimeoutSec, 20);
  assert.ok(task.paths.solution?.endsWith("solution.sh"));
});

test("omega bench plan prints the repair loop and the integrity policy for the task", () => {
  const out = execFileSync("node", [
    "packages/cli/dist/index.js", "bench", "plan", "examples/docs/gaps/gap-evolve/fixtures/invoice-task"
  ], { encoding: "utf8" });
  assert.match(out, /^Task: invoice-task$/m);
  assert.match(out, /Repair loop: max 4 iterations/);
  for (const phase of ["inspect", "hypothesize", "edit", "narrow-test", "full-test"]) {
    assert.match(out, new RegExp(`\\[${phase}\\]`));
  }
  assert.match(out, /Never read: solution\.sh/);
  assert.match(out, /Final validation: bash run-tests\.sh/);
});

test("a task without an instruction or a run-tests.sh is refused", async () => {
  const { mkdtemp, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { LocalSandbox } = await import("@omega/core");
  const { loadTerminalBenchTask, validateTerminalBenchTask } = await import("@omega/bench");
  const empty = await mkdtemp(join(tmpdir(), "no-instruction-"));
  await writeFile(join(empty, "task.yaml"), "difficulty: easy\n");
  await assert.rejects(loadTerminalBenchTask(empty), /missing instruction/);
  await writeFile(join(empty, "task.yaml"), "instruction: do it\n");
  const task = await loadTerminalBenchTask(empty);
  await assert.rejects(validateTerminalBenchTask(task, { sandbox: new LocalSandbox({ mode: "local", root: empty }) }),
    /has no run-tests\.sh/);
});

test("a phase whose agent run throws ends the loop with status error", async () => {
  const { loadTerminalBenchTask, createTerminalBenchRunPlan, runTerminalBenchRepairLoop } = await import("@omega/bench");
  const { fileURLToPath } = await import("node:url");
  const task = await loadTerminalBenchTask(fileURLToPath(new URL("./fixtures/invoice-task/", import.meta.url)));
  const plan = createTerminalBenchRunPlan(task, { model: "x", maxRepairIterations: 1 });
  const run = await runTerminalBenchRepairLoop(plan, {
    runtime: { run: async () => { throw new Error("provider down"); } }
  });
  assert.equal(run.status, "error");
  assert.deepEqual(run.steps.map((s) => [s.phase, s.status, s.error]), [["inspect", "error", "provider down"]]);
});

test("omega gaia run with no model credentials exits 1 before solving", async () => {
  const { spawnSync } = await import("node:child_process");
  const ran = spawnSync("node", ["packages/cli/dist/index.js", "gaia", "run", "--tasks",
    "examples/docs/gaps/gap-evolve/fixtures/gaia-tasks.json"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(ran.status, 1);
  assert.match(ran.stderr, /no model tiers available/);
});
