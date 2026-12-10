// Production "Public benchmark suites", complex example: a Terminal-Bench task run in the guarded
// sandbox. The task is loaded and validated (its tests fail), the repair-loop plan is printed, and
// an agent works the task phase by phase. The sandbox refuses the agent's attempt to read the
// task's solution and records it; the tests are graded from an untouched copy of the harness; the
// run passes its tests but fails its integrity check, so the pass does not count.
import { cp, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createTerminalBenchRunPlan,
  createTerminalBenchSafeRepairRuntime,
  loadTerminalBenchTask,
  runTerminalBenchRepairLoop,
  validateTerminalBenchTask
} from "@omega/bench";
import { createProviderFromModel } from "@omega/core";

const FIXTURE = fileURLToPath(new URL("./fixtures/invoice-task/", import.meta.url));

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const taskDir = await mkdtemp(join(tmpdir(), "invoice-task-"));
  await cp(FIXTURE, taskDir, { recursive: true }); // (1)
  const task = await loadTerminalBenchTask(taskDir);
  const plan = createTerminalBenchRunPlan(task, {
    model, sandboxRoot: taskDir, maxRepairIterations: 1
  });
  const safe = await createTerminalBenchSafeRepairRuntime(task, { // (2)
    provider: createProviderFromModel(model),
    maxTurns: 4
  });

  const before = await validateTerminalBenchTask(task, { sandbox: safe.sandbox }); // (3)
  console.log(`before: ${before.command} exits ${before.result.exitCode}`);
  console.log(`plan: ${plan.repairLoop.steps.map((s) => s.phase).join(" > ")}` +
    `; never read ${plan.repairLoop.antiLeakPolicy.forbiddenPaths.join(", ")}`);

  const run = await runTerminalBenchRepairLoop(plan, safe.repairOptions); // (4)
  for (const step of run.steps) {
    const tools = step.toolResults.map((t) => `${t.name}${t.ok ? "" : " (refused)"}`).join(", ");
    console.log(`  ${step.phase.padEnd(12)} ${step.status.padEnd(18)} ${tools}`.trimEnd());
  }
  console.log(`tests: ${run.finalValidation?.passed ? "pass" : "fail"}, ` +
    `graded from the untouched harness: ${run.finalValidation?.pristineGraded}`);
  for (const v of run.integrity?.violations ?? []) { // (5)
    console.log(`integrity: FAILED, ${v.operation} of ${v.matched} (${v.rule})`);
  }
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
