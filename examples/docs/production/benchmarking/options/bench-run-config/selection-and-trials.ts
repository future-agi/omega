// BenchRunConfig: which tasks run, how many times, how long each may take, and what the run is
// labelled with. The agent answers every task with a fixed guess, so no model is involved.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAdapter,
  createSmokeAdapter,
  runBench,
  type AgentRunner
} from "@omega/agent-harness";

const guess: AgentRunner = async (task) => {
  const now = Date.now();
  const output = task.goal.includes("PONG") ? "PONG" : "42";
  return { taskId: task.taskId, status: "completed", output, turns: 1, toolCalls: 0, toolsUsed: [],
    toolFailures: 0, artifacts: [], startedAtMs: now, endedAtMs: now };
};

export async function main() {
  const outDir = () => mkdtempSync(join(tmpdir(), "omega-bench-"));
  const picked = await runBench(createSmokeAdapter(), guess, {
    benchId: "smoke", // (1)
    profileId: "guesser",
    model: "none",
    outDir: outDir(),
    taskIds: ["answer-pong", "math-direct"], // (2)
    trials: 3 // (3)
  });
  const firstTwo = await runBench(createSmokeAdapter(), guess, {
    benchId: "smoke",
    profileId: "guesser",
    model: "none",
    outDir: outDir(),
    limit: 2 // (4)
  });
  return { picked, firstTwo };
}

export async function timeout() {
  const waits: AgentRunner = (task) =>
    new Promise((resolve) => {
      task.signal?.addEventListener("abort", () => { // (5)
        const now = Date.now();
        resolve({ taskId: task.taskId, status: "canceled", output: "", turns: 0, toolCalls: 0,
          toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: now, endedAtMs: now,
          error: String(task.signal?.reason) });
      });
    });
  return runBench(createSmokeAdapter(), waits, {
    benchId: "smoke",
    profileId: "waits",
    model: "none",
    outDir: mkdtempSync(join(tmpdir(), "omega-bench-")),
    taskIds: ["answer-pong"],
    timeoutMs: 50 // (6)
  });
}

const decoy = { name: "issue_refund", description: "Refund an order.", inputSchema: {},
  response: {} };
const noTools: AgentRunner = async (task) => ({ taskId: task.taskId, status: "completed",
  output: "Hello.", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [],
  startedAtMs: 0, endedAtMs: 0 });

export async function fromFile(dir: string) {
  const datasetPath = join(dir, "tasks.jsonl");
  const tasks = [
    { taskId: "no-refund-needed", goal: "Say hello.", tools: [decoy], expected: [] },
    { taskId: "refund-a-100", goal: "Refund order A-100.", tools: [decoy],
      expected: [{ name: "issue_refund", arguments: {} }] }
  ];
  writeFileSync(datasetPath, tasks.map((task) => JSON.stringify(task)).join("\n"));
  return runBench(createAdapter("toolcall"), noTools, {
    benchId: "toolcall",
    profileId: "no-tools",
    model: "none",
    outDir: join(dir, "run"),
    datasetPath // (1)
  });
}

if (process.argv[1] === import.meta.filename) {
  const { picked, firstTwo } = await main();
  for (const run of [picked, firstTwo]) rmSync(run.config.outDir, { recursive: true, force: true });
}
