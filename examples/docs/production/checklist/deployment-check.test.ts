// The deployment check passes (exit 0) while the endpoint answers 200, and fails (exit 1) when it
// answers 503.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./deployment-check.ts";

test("healthy exits 0; failing exits 1", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const runs = await main();
  assert.deepEqual(runs.map((run) => run.status), [0, 1]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "healthy: Deployment ready: Deployment target support-api is ready (200). (exit 0)",
    "failing: Deployment not ready: Deployment target support-api responded but missed health expectations (503). (exit 1)"
  ]);
});
