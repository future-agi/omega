// Each filter field narrows the list; fields left out match anything. A grant past its expiresAt lists as
// expired, and an active-grants filter leaves it out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryPermissionStore } from "@omega/core";
import { main, reviewScreen } from "./review-queue.ts";

const calls = (records: readonly { callId: string }[]) => records.map((record) => record.callId).sort();

test("request filters: every field set must match", async () => {
  const screen = await main();
  assert.deepEqual(calls(screen.adaPending), ["call-1", "call-2"], "ada's two pending calls");
  assert.deepEqual(calls(screen.oneRun), ["call-3", "call-4"], "run-2 in chat-2, whatever the status");
  assert.deepEqual(
    screen.oneRun.map((record) => record.status).sort(),
    ["approved", "approved"]
  );
  assert.deepEqual(calls(screen.acmeExports), ["call-1", "call-3"], "one tool, one workspace");
});

test("grant filters: agentId narrows by agent, and an expired grant lists as expired", async () => {
  const screen = await main();
  assert.deepEqual(calls(screen.reporterGrants), ["call-3"]);
  assert.equal(screen.reporterGrants[0]!.reviewerId, "ops-lead");
  assert.deepEqual(calls(screen.lapsed), ["call-4"]);
  assert.equal(screen.lapsed[0]!.agentId, "cashier");
  assert.equal(screen.lapsed[0]!.status, "expired");
});

test("an empty store lists nothing for any filter", async () => {
  const empty = await reviewScreen(new InMemoryPermissionStore());
  assert.deepEqual(Object.values(empty).map((list) => list.length), [0, 0, 0, 0, 0]);
});
