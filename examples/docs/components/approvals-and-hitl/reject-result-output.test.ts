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
    ["status: failed"],
    ['output: {"error":"Approval release-approval was rejected: Prod is frozen."}'],
    ['step: failed {"failure":"approval_rejected","approvalId":"release-approval","refusal":{"kind":"policy"}}']
  ]);
});
