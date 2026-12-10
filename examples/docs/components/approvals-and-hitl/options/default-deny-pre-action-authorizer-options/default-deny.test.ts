// trustedTools, allow and leaseIdFor on unannotated tools; composition; and the empty composition.
import assert from "node:assert/strict";
import { test } from "node:test";
import { composePreActionAuthorizers, type RuntimeContext } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { firewall, main, refundBudget } from "./default-deny.ts";

const MODEL = "openai:gpt-4o-mini";
const recorded = () => [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [
      { id: "call_1", name: "lookup_order", arguments: { orderId: "A-1" } },
      { id: "call_2", name: "issue_refund", arguments: { orderId: "A-1", amountUsd: 40 } },
      { id: "call_3", name: "issue_refund", arguments: { orderId: "A-2", amountUsd: 80 } },
      { id: "call_4", name: "issue_refund", arguments: { orderId: "A-2", amountUsd: 30 } },
      { id: "call_5", name: "delete_order", arguments: { orderId: "A-3" } }
    ]
  }),
  replyExchange(MODEL, { id: "02", text: "Refunded what I could." })
];

test("trusted runs, allow grants small refunds, a decision object refuses with its reason, the rest is denied", async () => {
  const { result } = await withReplay({ exchanges: recorded() }, () => main());
  assert.deepEqual(result.result.toolResults.map((call) => call.ok), [true, true, false, true, false]);
  assert.deepEqual(result.result.toolResults[2]!.content, {
    error: "pre-action authorization denied",
    reason: "Refunds over $50 need a person: $80."
  });
  assert.deepEqual(result.result.toolResults[4]!.content, {
    error: "pre-action authorization denied",
    reason: "default-deny: 'delete_order' is not trusted and no allow lease granted it"
  });
  assert.equal(result.result.toolResults[4]!.metadata?.preActionDenied, true);
  const decisions = result.trace.events.filter((event) => event.kind === "tool.preaction.authorized");
  assert.deepEqual(decisions.map((event) => [event.data.allowed, event.data.leaseId ?? null, event.data.reason]), [
    [true, "refund-desk:lookup_order:call_1", "trusted tool"],
    [true, "refund-desk:issue_refund:call_2", "granted by allow lease"],
    [false, null, "Refunds over $50 need a person: $80."],
    [true, "refund-desk:issue_refund:call_4", "granted by allow lease"],
    [false, null, "default-deny: 'delete_order' is not trusted and no allow lease granted it"]
  ]);
});

test("composed: both must allow, and the first deny wins", async () => {
  const { result } = await withReplay({ exchanges: recorded() }, () => main(firewall));
  assert.deepEqual(result.result.toolResults.map((call) => call.ok), [true, true, false, false, false]);
  assert.equal((result.result.toolResults[3]!.content as { reason: string }).reason, "Budget: $20 left.");
  const allowed = result.trace.events.find((event) => event.kind === "tool.preaction.authorized" && event.data.callId === "call_2")!;
  assert.equal(allowed.data.reason, "granted by allow lease; within budget");
  assert.equal(allowed.data.leaseId, "refund-desk:issue_refund:call_2");
});

test("composing nothing allows everything", async () => {
  const input = { toolName: "delete_order", toolCallId: "c", arguments: {}, context: {} as RuntimeContext };
  assert.equal((await composePreActionAuthorizers().authorize(input)).allowed, true);
  assert.equal((await refundBudget().authorize(input)).allowed, true);
});

test("an authorizer that throws rejects the run", async () => {
  const broken = { authorize: () => { throw new Error("policy service down"); } };
  await assert.rejects(withReplay({ exchanges: recorded().slice(0, 1) }, () => main(broken)), /policy service down/);
});
