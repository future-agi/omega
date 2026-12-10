// ModelRoutePolicyRecordFilter: each field narrows the list; a string is a policy id; limit keeps the
// newest records.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRouterReplies } from "../../router-replies.ts";
import { main } from "./filter.ts";

test("each filter field returns the records it names", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withRouterReplies(main);
  const lines = log.mock.calls.map((call) => String(call.arguments[0]).replace(/\s+/g, " "));
  assert.deepEqual(lines, [
    "all billing-model, support-model",
    '"learned-billing-model-routing-policy" billing-model',
    "{ routerId: support-model } support-model",
    "{ status: promoted } support-model",
    "{ statuses: [candidate, accepted] } billing-model",
    "{ releaseId: 2026-09-25 } support-model",
    "{ ownerId: billing-team } billing-model",
    "{ reviewerId: on-call-lead } support-model",
    "{ tag: weekly } billing-model, support-model",
    "{ tags: [weekly, support] } support-model",
    "{ tag: weekly, limit: 1 } billing-model"
  ]);
});
