// A plain two-agent team reviews as "ready": messages, routes, evidence and leases pass, and
// commitments and society governance are not required unless the options ask for them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./review.ts";

test("the review of a team run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const review = await main();
  assert.equal(review.status, "ready");
  assert.equal(review.ready, true);
  assert.deepEqual(
    review.checks.filter((check) => check.status !== "pass").map((check) => check.id),
    []
  );
  assert.deepEqual(review.summary.peers, ["Input", "Output", "Planner", "Writer"]);
  assert.deepEqual(review.actions.map((action) => action.id), []);
  assert.equal(log.mock.calls[0]?.arguments[0], "status: ready (score 1)");
});
