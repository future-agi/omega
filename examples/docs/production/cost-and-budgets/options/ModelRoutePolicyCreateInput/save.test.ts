// ModelRoutePolicyCreateInput: defaults, a duplicate save, every review field recorded, and a policy
// scoped by policy id and router id together.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRouterReplies } from "../../router-replies.ts";
import { main } from "./save.ts";

test("save records a versioned policy with the fields it is given", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withRouterReplies(main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "learned-support-model-routing-policy v1 on support-model: candidate, tags model-route-policy",
    "saved again: same record",
    "support-routing v1 on support-model: accepted, tags support model-route-policy, reviewed",
    "support-routing v1 on support-eu: candidate, tags model-route-policy"
  ]);
  const { reviewed } = result;
  assert.equal(reviewed.releaseId, "2026-09-25");
  assert.equal(reviewed.ownerId, "platform-team");
  assert.equal(reviewed.reviewerId, "on-call-lead");
  assert.equal(reviewed.reviewNotes, "Anthropic answered every question OpenAI failed.");
  assert.deepEqual(reviewed.metadata, { window: "last 4 support questions" });
  assert.equal(result.plain.reviewedAt, undefined, "a candidate has no review time");
  assert.deepEqual(result.eu.routePriorities, reviewed.routePriorities, "routerId changes where the policy applies, not its priorities");
});
