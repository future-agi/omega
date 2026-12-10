// Options of runTerminalBenchRepairLoop and createTerminalBenchSafeRepairRuntime: whether the loop
// stops at the first passing validation, the checkpoints it writes, resuming from earlier steps,
// and the sandbox root. The model is passed in; the test passes a scripted one.
import { cp, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelProvider } from "@omega/core";
import {
  createTerminalBenchRunPlan,
  createTerminalBenchSafeRepairRuntime,
  loadTerminalBenchTask,
  runTerminalBenchRepairLoop,
  type TerminalBenchRepairRunOptions
} from "@omega/bench";

const FIXTURE = fileURLToPath(new URL("../fixtures/invoice-task/", import.meta.url));

export async function main(provider: ModelProvider) {
  const lines: string[] = [];
  let earlier: TerminalBenchRepairRunOptions["previousSteps"] = [];
  const cases: Record<string, Partial<TerminalBenchRepairRunOptions>> = {
    "defaults": {},
    "stopOnValidationPass false": { stopOnValidationPass: false }, // (1)
    "resume after 3 steps": { resumeFromRunId: "run-1" } // (2)
  };
  for (const [label, options] of Object.entries(cases)) {
    const dir = await mkdtemp(join(tmpdir(), "repair-"));
    await cp(FIXTURE, dir, { recursive: true });
    const task = await loadTerminalBenchTask(dir);
    const plan = createTerminalBenchRunPlan(task, {
      model: provider.id, sandboxRoot: dir, maxRepairIterations: 2
    });
    const safe = await createTerminalBenchSafeRepairRuntime(task, { provider, maxTurns: 3 });
    const statuses: string[] = [];
    const run = await runTerminalBenchRepairLoop(plan, {
      ...safe.repairOptions,
      runId: `run-${lines.length + 1}`,
      onCheckpoint: (c) => { statuses.push(c.status); }, // (3)
      ...(options.resumeFromRunId !== undefined ? { previousSteps: earlier.slice(0, 3) } : {}),
      ...options
    });
    earlier = run.steps;
    const checks = run.steps.flatMap((s) => (s.validation ? [s.validation.passed] : []))
      .map((passed) => (passed ? "pass" : "fail"));
    lines.push(`${label.padEnd(27)} ${run.steps.length} steps (${run.inheritedSteps} inherited), ` +
      `validations ${checks.join(" ")}, checkpoints ${statuses.length}, last ${statuses.at(-1)}`);
  }

  const task = await loadTerminalBenchTask(FIXTURE);
  const elsewhere = createTerminalBenchSafeRepairRuntime(task, { provider, sandboxRoot: tmpdir() });
  await elsewhere.catch((error: Error) => { // (4)
    lines.push(`sandboxRoot elsewhere: ${error.message.split(" so ")[0]}`);
  });
  for (const line of lines) console.log(line);
  return lines;
}
