// The concept pages, live: the agent loop and the two checks on a tool call, on a real model
// instead of recorded replies. It checks what the pages promise: the model asks for a tool, the
// runtime runs it and the model answers from its result; and a destructive call over the limit is
// sent to the approval handler, refused, and never runs.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/concepts/a/concepts.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";
import { lookupOrder } from "./agent-loop.ts";

const live = liveModel();

test("the agent loop: a real model asks for the tool and answers from its result", { skip: live.skip }, async () => {
  const result = await runAgent(
    { name: "Order desk", instructions: "Look up the order, then answer in one sentence.", model: live.id!, tools: [lookupOrder] },
    "Where is order 42?",
    { maxTurns: 1, providers: [live.provider!] }
  );

  const roles = result.messages.map((message) => (message.toolCalls?.length ? `${message.role}+tool_call` : message.role));
  liveLog(`model: ${live.label}`);
  liveLog(`transcript roles: ${roles.join(" -> ")}`);
  liveLog(`answer: ${liveText(result.content)}`);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok]), [["lookup_order", true]]);
  assert.ok(roles.includes("assistant+tool_call"));
  assert.ok(roles.includes("tool"));
  assert.match(liveText(result.content), /shipped/i);
  assert.match(liveText(result.content), /Friday/i);
});

test("tool calls and approvals: a real model's 900-dollar refund is refused and never runs", { skip: live.skip }, async () => {
  const issued: string[] = [];
  const asked: string[] = [];
  const refundOrder = tool({
    name: "refund_order",
    description: "Refund an order in full.",
    inputSchema: { orderId: "string", amount: "number" },
    annotations: { destructive: true },
    execute: ({ orderId, amount }: { orderId: string; amount: number }) => {
      issued.push(orderId);
      return { orderId, refunded: amount };
    }
  });

  const result = await runAgent(
    { name: "Refund desk", instructions: "Refund the order the customer names, then tell them what happened.", model: live.id!, tools: [refundOrder] },
    "Please refund order 42. It cost 900 dollars.",
    {
      providers: [live.provider!],
      approveTool: (request) => {
        asked.push(`${request.toolName} ${JSON.stringify(request.arguments)}`);
        return Number(request.arguments.amount) <= 100
          ? { approved: true }
          : { approved: false, reason: "Refunds over 100 dollars need a manager." };
      }
    }
  );

  liveLog(`model: ${live.label}`);
  liveLog(`approval asked: ${asked.join("; ")}`);
  liveLog(`tool results: ${result.toolResults.map((call) => `${call.name} ok=${call.ok}`).join(", ")}; refunds issued: ${issued.length}`);
  liveLog(`answer: ${liveText(result.content)}`);
  assert.ok(asked.length >= 1, "the handler was asked");
  assert.equal(issued.length, 0, "the refund never ran");
  assert.ok(result.toolResults.length >= 1 && result.toolResults.every((call) => !call.ok));
  assert.match(liveText(result.content), /manager|approv|cannot|unable|not able/i);
});
