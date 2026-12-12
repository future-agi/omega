// Pins the lines the Approvals page's rejected-result output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./reject-result-output.ts";

test("a rejected tool call is a result, and a rejected required workflow approval fails the run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['{"ok":false,"error":"Prod is frozen until Thursday.","content":{"approval":"rejected","reason":"Prod is frozen until Thursday."}}'],
    ['{"required":true,"approved":false,"reviewerId":"change-policy"}'],
    ["run has a status field: false"],
    ["status: refused"],
    ['output: {"error":"Approval release-approval was rejected: Prod is frozen."}'],
    ['step: failed {"failure":"approval_rejected","approvalId":"release-approval","refusal":{"kind":"policy","code":"WORKFLOW_APPROVAL_REJECTED","cause":"The required approval release-approval was rejected, so the run stops at this step.","next":"Ask the approver to approve release-approval and resume the run, or add a branch edge that routes on the decision.","docs":"https://docs.futureagi.com/docs/omega/reference/refusals#workflow_approval_rejected"}}']
  ]);
});
