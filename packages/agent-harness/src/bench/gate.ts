// The `agent-harness bench run --min-pass` gate: one concern — does a finished run clear the
// threshold? A run that skipped tasks (a missing host requirement, a prepare crash) did not measure
// them, so it does not clear the gate, however many of the other attempts passed.

import type { BenchRunResult } from "./types.js";

/** Why `run` fails a `--min-pass minPass` gate, or undefined when it clears it. */
export function benchGateFailure(run: Pick<BenchRunResult, "attempts" | "skipped">, minPass: number): string | undefined {
  const passed = run.attempts.filter((attempt) => attempt.score.pass).length;
  if (passed < minPass) return `${passed} passed, below --min-pass ${minPass}`;
  const first = run.skipped[0];
  if (first !== undefined) {
    return `${run.skipped.length} task(s) skipped for host or infrastructure reasons (${first.taskId}: ${first.reason}); ` +
      "a --min-pass gate needs every task to run";
  }
  return undefined;
}
