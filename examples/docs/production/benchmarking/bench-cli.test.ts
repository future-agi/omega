// The CLI transcript: omega bench smoke validates, the presets list, and the benchmark agent on the
// echo model passes the three smoke tasks a parrot passes, and exits 0 whatever the score.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./bench-cli.ts";

test("exit codes and the smoke score on the echo model", () => {
  const { lines, passRate } = main();
  assert.deepEqual(lines.slice(0, 15), [
    "$ omega bench smoke",
    "Task: omega-bench-smoke-<id>",
    "Provider: omega-bench-smoke",
    "Sandbox: local",
    "Run: <run id>",
    "Trace: <trace id>",
    "Tool calls: 1",
    "Learning items: 0",
    "Memories written: 2",
    "",
    "Final output: Smoke task complete.",
    "",
    "Validation: passed (<n>ms)",
    "Command: bash run-tests.sh",
    "(exit 0)"
  ]);
  assert.ok(lines.includes("- release-candidate: Release Candidate (release) minAccuracy=0.88"));
  const harness = lines.indexOf(
    "$ node packages/agent-harness/dist/cli.js bench run smoke --model echo --out .omega/bench-runs/smoke-echo"
  );
  assert.ok(harness > 0);
  assert.equal(lines[harness + 1], "[bench] smoke profile=full model=echo out=.omega/bench-runs/smoke-echo");
  assert.equal(lines.at(-2), "smoke: 3/7 passed · report at .omega/bench-runs/smoke-echo/report.md");
  assert.equal(lines.at(-1), "(exit 0)", "agent-harness bench run exits 0 whatever the score");
  assert.equal(Number(passRate!.toFixed(3)), 0.429);
});
