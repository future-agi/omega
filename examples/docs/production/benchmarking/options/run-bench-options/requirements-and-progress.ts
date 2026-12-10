// RunBenchOptions: probe the host for what a bench needs, watch each attempt as it finishes, and fix
// the clock. The adapter below needs Docker, which the probe reports as missing.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSmokeAdapter,
  runBench,
  type AgentRunner,
  type AttemptRecord,
  type BenchAdapter
} from "@omega/agent-harness";

const pong: AgentRunner = async (task) => ({
  taskId: task.taskId,
  status: "completed",
  output: "PONG",
  turns: 1,
  toolCalls: 0,
  toolsUsed: [],
  toolFailures: 0,
  artifacts: [],
  startedAtMs: 0,
  endedAtMs: 0
});
const config = (profileId: string) => ({
  benchId: "smoke",
  profileId,
  model: "none",
  outDir: mkdtempSync(join(tmpdir(), "omega-bench-")),
  taskIds: ["answer-pong"]
});

export async function main() {
  const needsDocker: BenchAdapter = { ...createSmokeAdapter(), requires: ["docker"] };
  const probe = async (requirement: string) => requirement !== "docker"; // (1)

  const unprobed = await runBench(needsDocker, pong, config("unprobed")); // (2)
  const probed = await runBench(needsDocker, pong, config("probed"), { checkRequirement: probe });

  const seen: AttemptRecord[] = [];
  const watched = await runBench(createSmokeAdapter(), pong, config("watched"), {
    onAttempt: (attempt) => seen.push(attempt), // (3)
    now: () => Date.UTC(2026, 8, 25) // (4)
  });
  return { unprobed, probed, watched, seen };
}

if (process.argv[1] === import.meta.filename) {
  const runs = await main();
  for (const run of [runs.unprobed, runs.probed, runs.watched]) {
    rmSync(run.config.outDir, { recursive: true, force: true });
  }
}
