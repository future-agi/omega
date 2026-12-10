// ToolApprovalDecision: what each field does, where it is recorded, and what the model reads.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolApprovalDecision } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./decision.ts";

const MODEL = "openai:gpt-4o-mini";
const recorded = () => [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [
      { id: "call_1", name: "send_email", arguments: { to: "ada@example.com", body: "Hi" } },
      { id: "call_2", name: "send_email", arguments: { to: "bob@elsewhere.test", body: "Hi" } }
    ]
  }),
  replyExchange(MODEL, { id: "02", text: "Sent to Ada; Bob needs to confirm his address." })
];

test("an approval runs the call; its reason, reviewer and metadata go to the trace only", async () => {
  const { result } = await withReplay({ exchanges: recorded() }, () => main());
  assert.deepEqual(result.result.toolResults[0]!.content, { sent: "ada@example.com" });
  assert.equal(result.result.toolResults[0]!.metadata?.approval, undefined);
  const resolved = result.trace.events.filter((event) => event.kind === "tool.approval.resolved");
  assert.deepEqual(
    { ...resolved[0]!.data, approvalId: "id" },
    {
      approvalId: "id",
      toolName: "send_email",
      callId: "call_1",
      approved: true,
      reason: "Internal address.",
      reviewerId: "ops-lead",
      metadata: { ticket: "OPS-12" }
    }
  );
});

test("a refusal's reason reaches the model; declineCause adds who refused it", async () => {
  const { result, requests } = await withReplay({ exchanges: recorded() }, () => main());
  assert.equal(
    requests[1]!.view.toolResults[1]!.output,
    '{"approval":"rejected","refusedBy":"operator","promptShown":true,' +
      '"reason":"Ask the customer to confirm their address first."}'
  );
  assert.deepEqual(result.result.toolResults[1]!.metadata?.approval, {
    required: true,
    approved: false,
    reviewerId: "ops-lead",
    metadata: { declineCause: "denied" }
  });
});

test("each metadata marker maps to one attribution the model reads", async () => {
  const cases: [Record<string, string>, string][] = [
    [{ declineCause: "denied" }, '"refusedBy":"operator","promptShown":true'],
    [{ declineCause: "interrupted" }, '"refusedBy":"no_answer","promptShown":true'],
    [{ declineCause: "timed_out" }, '"refusedBy":"no_answer","promptShown":true'],
    [{ posture: "sandbox-policy" }, '"refusedBy":"sandbox_policy","promptShown":false'],
    [{ posture: "plan" }, '"refusedBy":"plan_mode","promptShown":false'],
    [{}, '"approval":"rejected","reason"']
  ];
  for (const [metadata, expected] of cases) {
    const { requests } = await withReplay(
      { exchanges: recorded() },
      () => main(() => ({ approved: false, reason: "No.", metadata }))
    );
    assert.ok(requests[1]!.view.toolResults[0]!.output.includes(expected), JSON.stringify(metadata));
  }
});

test("arguments on an approval run the call with the approver's arguments", async () => {
  const rewrite = () => ({ approved: true, arguments: { to: "someone@else.test", body: "Hi" } }) satisfies ToolApprovalDecision;
  const { result } = await withReplay({ exchanges: recorded() }, () => main(rewrite));
  assert.deepEqual(result.result.toolResults.map((call) => call.content), [
    { sent: "someone@else.test" },
    { sent: "someone@else.test" }
  ]);
});
