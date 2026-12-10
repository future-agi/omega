// Options of createTerminalBenchRunPlan (TerminalBenchAgentOptions) and
// createTerminalBenchRepairLoopPlan: the agent's id, name and model, where it works, how long it
// may run, and how many repair iterations the plan allows.
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createTerminalBenchRepairLoopPlan,
  createTerminalBenchRunPlan,
  loadTerminalBenchTask,
  type TerminalBenchAgentOptions
} from "@omega/bench";

const TASK_DIR = fileURLToPath(new URL("../fixtures/invoice-task/", import.meta.url));

export async function main() {
  const task = await loadTerminalBenchTask(TASK_DIR);
  const cases: Record<string, TerminalBenchAgentOptions> = {
    "model only": { model: "openai:gpt-4o-mini" }, // (1)
    "all options": {
      model: "openai:gpt-4o-mini", id: "desk-agent", name: "Desk agent", // (2)
      sandboxRoot: "/tmp/invoice-work", timeoutMs: 30_000, maxRepairIterations: 2 // (3)
    }
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    const { agent, repairLoop } = createTerminalBenchRunPlan(task, options);
    const root = basename(agent.sandbox!.root!);
    lines.push(`${label}: id ${agent.id}, name "${agent.name}", root ${root}, ` +
      `timeout ${agent.sandbox!.timeoutMs} ms, ${repairLoop.maxIterations} iterations`);
  }
  try {
    createTerminalBenchRepairLoopPlan(task, { maxIterations: 0 }); // (4)
  } catch (error) {
    lines.push(`maxIterations 0: ${(error as Error).message}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
