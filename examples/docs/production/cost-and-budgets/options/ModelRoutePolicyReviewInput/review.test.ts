// ModelRoutePolicyReviewInput: the status each review sets, the fields it keeps or replaces, and the
// supersession a promotion writes. Also: a newer candidate is what latest() returns for the router.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRouterReplies } from "../../router-replies.ts";
import { main } from "./review.ts";

test("review records the decision; promoting v2 supersedes v1", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withRouterReplies(main, 2);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "after saving v2:    latest is v2 (candidate)",
    "v2: promoted, reviewer on-call-lead, notes none",
    "v1: superseded, reviewer on-call-lead, notes Matches the outage log."
  ]);
  const v1 = await result.store.get(result.v1.id);
  assert.equal(v1?.releaseId, "2026-09-25");
  assert.deepEqual(v1?.metadata?.ticket, "outage-review", "review metadata is merged into the record's");
  assert.equal(v1?.metadata?.supersededBy, result.v2.id);
});

test("status candidate clears the review time; an unknown id throws", async () => {
  const { result } = await withRouterReplies(main, 2);
  const back = await result.store.review(result.v2.id, { status: "candidate" });
  assert.equal(back.reviewedAt, undefined);
  assert.equal(back.reviewerId, "on-call-lead", "fields the review leaves out are kept");
  const retired = await result.store.retire(result.v1.id);
  assert.equal(retired.status, "retired");
  await assert.rejects(result.store.review("model_route_policy_missing", { status: "accepted" }), /Model route policy not found/);
});
