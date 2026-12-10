// Tenancy and identity page: a user-scoped record reaches the model only on the run whose userId
// matches its owner. A different user and a missing userId are both refused (fail closed).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkQueue } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main } from "./tenancy-and-identity.ts";
import { PLAN_FACT, TENANCY_EXCHANGES } from "./tenancy-and-identity-replies.ts";

test("recall follows the run's userId and fails closed without one", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: TENANCY_EXCHANGES }, main);

  // What each model call was shown: only Alice's run carries her record in the system prompt.
  const emptyRecall = "Answer in one sentence.\n\nMemory context:\nIf the question requires a remembered fact missing from the conversation, reply exactly: not in memory";
  assert.ok(requests[0]!.view.system.includes(PLAN_FACT));
  assert.equal(requests[1]!.view.system, emptyRecall);
  assert.equal(requests[2]!.view.system, emptyRecall);

  assert.deepEqual(result.map((run) => run.memoriesRecalled?.length ?? 0), [1, 0, 0]);
  assert.equal(result[0]!.memoriesRecalled?.[0]?.ownerId, "alice");
  // No sessionId was passed, so each run got a fresh one.
  assert.equal(new Set(result.map((run) => run.sessionId)).size, 3);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "alice: recalled 1",
    "bob: recalled 0",
    "no userId: recalled 0"
  ]);
});

test("the work queue keys deduplication by tenant", () => {
  const queue = createWorkQueue();
  const job = { idempotencyKey: "nightly-report", kind: "report", payload: {} };
  const first = queue.enqueue({ ...job, tenantId: "acme" });
  const again = queue.enqueue({ ...job, tenantId: "acme" });
  const other = queue.enqueue({ ...job, tenantId: "globex" });
  assert.equal(again.deduped, true);
  assert.equal(again.item.id, first.item.id);
  // The same key under another tenant is a separate item, not a duplicate.
  assert.equal(other.deduped, false);
  assert.notEqual(other.item.id, first.item.id);
});
