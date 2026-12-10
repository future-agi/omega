// Pins the lines the Handoffs and teams page's "Routes that need approval" output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./approve-a-handoff-output.ts";

test("the output script prints what the page shows", async () => {
  assert.deepEqual(await main(), [
    "approved",
    "  ran: triage -> security",
    "  answer: I locked the account and sent a recovery link to your old email.",
    '  handoffApprovals: [{"fromAgentId":"triage","toAgentId":"security","approved":true,"reviewerId":"security-lead"}]',
    "refused",
    "  ran: triage",
    "  still requested: security",
    '  blocked: {"toAgentId":"security","reason":"Verify the caller first.","reviewerId":"security-lead"}'
  ]);
});
