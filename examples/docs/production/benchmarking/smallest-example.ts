// The benchmarking page's smallest example: run an agent on two tasks of the built-in smoke bench,
// score the run, and read the pass rate with its confidence interval.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSmokeAdapter, runBench, scoreRun } from "@omega/agent-harness";
import { createMyAgent } from "./my-agent.ts";

export async function main(outDir = mkdtempSync(join(tmpdir(), "omega-bench-"))) {
  const run = await runBench(createSmokeAdapter(), createMyAgent(), { // (1)
    benchId: "smoke",
    profileId: "my-agent",
    model: "openai:gpt-4o-mini",
    outDir, // (2)
    taskIds: ["answer-pong", "read-file"]
  });
  const scored = await scoreRun(run); // (3)

  for (const attempt of run.attempts) {
    const verdict = attempt.score.pass ? "PASS" : "FAIL";
    console.log(`${verdict}  ${attempt.taskId}  graded by ${attempt.score.grader}`);
  }
  const { passRate, trials, costUsdKnown } = scored.rollup;
  const ci = scored.scorecard.reliability?.anyPassCi95;
  console.log(`pass rate ${passRate} over ${trials} attempts; cost known: ${costUsdKnown}`);
  console.log(`95% interval: ${ci?.low.toFixed(3)} to ${ci?.high.toFixed(3)}`); // (4)
  return { run, scored };
}

if (process.argv[1] === import.meta.filename) await main();
