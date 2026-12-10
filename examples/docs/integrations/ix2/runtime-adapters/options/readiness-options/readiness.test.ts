// Readiness: kind defaults, resolved refs, evidence warnings and the rollback rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./readiness.ts";

test("each option moves the status as documented", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "defaults                     blocked: missing_protocol(critical), missing_credential(critical)",
    "webhook, credential resolved ready: no findings",
    "evidence not resolved        review_required: missing_evidence(warning)",
    "evidence resolved            ready: no findings",
    "rollback required            blocked: missing_capability(critical), missing_rollback(critical)"
  ]);
});
