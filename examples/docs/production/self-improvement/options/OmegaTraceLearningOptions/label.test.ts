// source, tags, ownerId, releaseId, workflowId, metadata and agentId: recorded on each item, and the
// agent whose learning policy decides what is captured.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { twoToolReplies } from "../../replies.ts";
import { main } from "./label.ts";

test("the labels land on the item; agentId picks whose policy applies", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withReplay({ exchanges: ["1", "2", "3"].flatMap(twoToolReplies) }, main);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "source nightly-review, owner support-lead, release 2026-09-25, ticket desk-118",
    "workflow order-triage, last tags procedure billing-outage",
    "recorded for support-bot; for billing-bot: 0 items"
  ]);
});
