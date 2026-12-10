// A rejected tool call is a refused result; a rejected required workflow approval fails the run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./smallest-example-output.ts";
import { toolRejection, workflowRejection } from "./reject-result.ts";

test("a rejected tool call is ok:false with the approval attribution, not a failed run", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result: refused } = await withReplay({ exchanges: RECORDED }, toolRejection);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, "Prod is frozen until Thursday.");
  assert.deepEqual(refused.content, { approval: "rejected", reason: "Prod is frozen until Thursday." });
  assert.equal((refused.metadata?.approval as { approved: boolean }).approved, false);
});

test("a rejected required approval with no conditional edge fails the workflow", async (t) => {
  t.mock.method(console, "log", () => {});
  const result = await workflowRejection();
  assert.equal(result.status, "refused");
  assert.deepEqual(result.output, { error: "Approval release-approval was rejected: Prod is frozen." });
});
