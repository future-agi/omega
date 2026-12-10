// The code behind "Benchmark your agent". Each `### Step` on the page includes one range of this
// file, in page order.
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  buildFailureReport,
  createSmokeAdapter,
  runBench,
  scoreRun,
  writeReport
} from "@omega/agent-harness";
import type { AgentRunner } from "@omega/agent-harness";
import { runAgent, tool } from "@omega/sdk";

// Step 1: wrap your agent as the function a bench calls: a task in, a result out.
export const myAgent: AgentRunner = async (task) => {
  const startedAtMs = Date.now();
  const workdir = task.workdir!;
  for (const file of task.seedFiles ?? []) {
    writeFileSync(join(workdir, file.path), file.contents); // (1)
  }
  const readFile = tool({
    name: "read_file",
    description: "Read a text file from the task workspace.",
    inputSchema: { path: "string" },
    annotations: { readOnly: true },
    execute: ({ path }: { path: string }) => {
      const full = resolve(workdir, path);
      if (relative(workdir, full).startsWith("..")) {
        throw new Error(`${path} is outside the task workspace`);
      }
      return { path, contents: readFileSync(full, "utf8") };
    }
  });
  const run = await runAgent(
    {
      name: "Bench agent",
      instructions: "Do the task. Read files with read_file. Reply with only the answer.",
      model: "openai:gpt-4o-mini",
      tools: [readFile]
    },
    task.goal,
    task.signal !== undefined ? { run: { signal: task.signal } } : {} // (2)
  );
  return {
    taskId: task.taskId,
    status: "completed",
    output: String(run.content),
    turns: run.messages.filter((message) => message.role === "assistant").length, // (3)
    toolCalls: run.toolResults.length,
    toolsUsed: [...new Set(run.toolResults.map((call) => call.name))],
    toolFailures: run.toolResults.filter((call) => !call.ok).length,
    artifacts: [],
    startedAtMs,
    endedAtMs: Date.now()
  };
};

// Step 2: an agent that does no work. Whatever it passes, the graders give away.
export const parrot: AgentRunner = async (task) => ({
  taskId: task.taskId,
  status: "completed",
  output: `You asked: ${task.goal}`,
  turns: 1,
  toolCalls: 0,
  toolsUsed: [],
  toolFailures: 0,
  artifacts: [],
  startedAtMs: Date.now(),
  endedAtMs: Date.now()
});

// Step 3: run one agent on the smoke bench, score the run, classify its failures, write a report.
export async function bench(name: string, agent: AgentRunner, root: string) {
  const outDir = join(root, name);
  const run = await runBench(createSmokeAdapter(), agent, {
    benchId: "smoke",
    profileId: name,
    model: "openai:gpt-4o-mini",
    outDir // (1)
  });
  const scored = await scoreRun(run);
  const failures = buildFailureReport(run.attempts);
  const report = writeReport(outDir, run, scored, failures);
  return { run, scored, failures, report };
}

// Step 4: read your agent's result against the floor the parrot sets.
const pct = (value: number | undefined) => `${((value ?? 0) * 100).toFixed(1)}%`;

export async function main(root = ".omega/bench") {
  const floor = await bench("parrot", parrot, root);
  const mine = await bench("my-agent", myAgent, root);
  for (const [name, { run }] of [["parrot", floor], ["my-agent", mine]] as const) {
    const passed = run.attempts.filter((attempt) => attempt.score.pass);
    const ids = passed.map((attempt) => attempt.taskId).join(" ");
    console.log(`${name}: ${passed.length}/${run.attempts.length} passed  ${ids}`);
  }
  const rate = mine.scored.rollup.passRate ?? 0;
  const floorRate = floor.scored.rollup.passRate ?? 0;
  const ci = mine.scored.scorecard.reliability?.anyPassCi95; // (1)
  console.log(`pass rate ${pct(rate)}, floor ${pct(floorRate)}`);
  console.log(`95% interval ${pct(ci?.low)} to ${pct(ci?.high)}`);
  console.log(`cost known: ${mine.scored.rollup.costUsdKnown}`);
  for (const failure of mine.failures.perAttempt) {
    console.log(`failed ${failure.taskId}: ${failure.category} (${failure.evidence})`); // (2)
  }
  console.log(`report: ${mine.report.reportPath}`);
  return { floor, mine, beatsFloor: rate > floorRate };
}

if (process.argv[1] === import.meta.filename) {
  const { beatsFloor } = await main();
  process.exitCode = beatsFloor ? 0 : 1; // (3)
}
