// `approveTool`, `approvalRiskThreshold`, `approvalRequired`: who is asked, and what a denial looks like.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer, callTools } from "../../replies.ts";
import { main } from "./approvals.ts";

test("destructive calls are denied with no handler, decided by approveTool, and the other two options widen what is asked", async () => {
  const refund = (id: string, reply: string) =>
    callTools([{ id, name: "refund_order", arguments: { orderId: "A-1042", amountUsd: 40 } }], reply);
  const exchanges = [
    refund("call_01", "01"),
    answer("I cannot refund it.", "02"),
    refund("call_03", "03"),
    answer("Refunded.", "04"),
    callTools([{ id: "call_05", name: "email_customer", arguments: { orderId: "A-1042", text: "It shipped." } }], "05"),
    answer("Sent.", "06"),
    callTools([{ id: "call_07", name: "lookup_order", arguments: { orderId: "A-1042" } }], "07"),
    answer("I cannot look it up now.", "08")
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.noHandler.toolResults[0]!.ok, false);
  assert.equal(result.noHandler.toolResults[0]!.error, "Tool approval is required, but no approval handler is configured.");
  assert.match(requests[1]!.view.toolResults[0]!.output, /"approval":"rejected"/);
  assert.deepEqual(result.withHandler.toolResults[0]!.content, { orderId: "A-1042", refundedUsd: 40 });
  assert.equal(result.mediumGated.toolResults[0]!.ok, true);
  assert.equal(result.lookupAsked.toolResults[0]!.error, "not during the audit");
  assert.deepEqual(result.asked, ["email_customer", "lookup_order: order data is private"]);
});
