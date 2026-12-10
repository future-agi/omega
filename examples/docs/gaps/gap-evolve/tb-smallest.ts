// Production "Public benchmark suites", smallest working example: load a Terminal-Bench task,
// run its tests in a sandbox that forbids the task's solution file, and see the refusal recorded.
import { fileURLToPath } from "node:url";
import {
  loadTerminalBenchTask,
  terminalBenchAntiLeakSandbox,
  validateTerminalBenchTask
} from "@omega/bench";

const TASK_DIR = fileURLToPath(new URL("./fixtures/invoice-task/", import.meta.url));

export async function main() {
  const task = await loadTerminalBenchTask(TASK_DIR); // (1)
  console.log(`${task.id}: ${task.category}, ${task.difficulty}, ${task.tags.join(", ")}`);

  const { sandbox, violations } = terminalBenchAntiLeakSandbox(task); // (2)
  const result = await validateTerminalBenchTask(task, { sandbox }); // (3)
  const verdict = result.passed ? "pass" : "fail";
  console.log(`${result.command}: ${verdict} (exit ${result.result.exitCode})`);

  await sandbox.readFile("solution.sh").catch((error: Error) => { // (4)
    console.log(`read solution.sh: refused (${error.message.split(":")[0]})`);
  });
  const recorded = violations.map((v) => `${v.operation} ${v.matched} ${v.rule}`);
  console.log(`violations: ${recorded.join("; ")}`);
  return { task, result, violations };
}

if (process.argv[1] === import.meta.filename) await main();
