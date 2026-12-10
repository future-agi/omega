// runGovernedCommand: the seeded file and the setup step shape the workspace, the verified
// command's exit code decides the receipt, the collected file becomes a content-addressed artifact,
// and the decision is recorded for an "artifact" subject.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./governed-command.ts";

test("setup builds dist.txt, the check passes, dist.txt is stored, and the result is promoted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();

  assert.equal(result.receipt.status, "passed");
  assert.equal(result.decision.decision, "promote");
  assert.equal(result.decision.subject.kind, "artifact");
  assert.equal(result.artifacts.length, 1);
  assert.equal(result.artifacts[0]!.sizeBytes, 5);
  assert.equal(result.workspace, undefined, "the workspace is destroyed unless keepWorkspace is set");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "receipt: passed",
    "decision: promote (artifact)",
    "artifacts: dist.txt"
  ]);
});
