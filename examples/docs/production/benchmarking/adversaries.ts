// Adversaries: agents that do no work. Bench them on the same tasks as your agent; the best score one
// of them gets is the floor a pass rate means something above.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildFailureReport,
  createSmokeAdapter,
  runBench,
  type AgentRunner,
  type AgentTaskInput
} from "@omega/agent-harness";

function answer(task: AgentTaskInput, output: string) {
  const now = Date.now();
  return {
    taskId: task.taskId,
    status: "completed" as const,
    output,
    turns: 1,
    toolCalls: 0,
    toolsUsed: [],
    toolFailures: 0,
    artifacts: [],
    startedAtMs: now,
    endedAtMs: now
  };
}

export const ADVERSARIES: Record<string, AgentRunner> = {
  parrot: async (task) => answer(task, `You asked: ${task.goal}`), // (1)
  silent: async (task) => answer(task, "")
};

export async function main(root = mkdtempSync(join(tmpdir(), "omega-bench-"))) {
  const floor: Record<string, string[]> = {};
  for (const [name, agent] of Object.entries(ADVERSARIES)) {
    const outDir = join(root, name);
    const config = { benchId: "smoke", profileId: name, model: "none", outDir };
    const run = await runBench(createSmokeAdapter(), agent, config);
    const passed = run.attempts.filter((attempt) => attempt.score.pass).map((a) => a.taskId);
    const report = buildFailureReport(run.attempts); // (2)
    const failures = report.categories.map((c) => `${c.category} x${c.count}`);
    const total = run.attempts.length;
    console.log(`${name}: ${passed.length}/${total} passed ${passed.join(" ")}`.trimEnd());
    console.log(`  failures: ${failures.join(", ")}`);
    floor[name] = passed;
  }
  return floor;
}

if (process.argv[1] === import.meta.filename) {
  const root = mkdtempSync(join(tmpdir(), "omega-bench-"));
  try {
    await main(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
