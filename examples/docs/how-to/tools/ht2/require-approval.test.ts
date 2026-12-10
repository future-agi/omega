// "Require approval": the reviewer is asked once per gated call, a refused call never runs, the model
// reads the refusal, and the variations the page names behave as it says.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as output, RECORDED, scriptedReviewer } from "./require-approval-output.ts";
import { askAPerson, main, refundOrder } from "./require-approval.ts";

/** The same two model turns as the check, without its expectations on what the model is shown. */
const ANY_OUTCOME = RECORDED.map((exchange) => ({ ...exchange, request: { method: "POST", url: exchange.request.url } }));

test("the check prints both questions, one refund that ran, one that was refused, and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'Approve refund_order {"orderId":"A-17","amountUsd":40}? Refunds move money. [y/N] y',
    'Approve refund_order {"orderId":"B-22","amountUsd":900}? Refunds move money. [y/N] n',
    'refund_order ran: {"orderId":"A-17","refundedUsd":40}',
    'refund_order refused: {"approval":"rejected","reason":"Refused by the reviewer."}',
    "answer: Refunded $40 on A-17; the $900 refund on B-22 was refused by the reviewer."
  ]);
  assert.deepEqual(result.toolResults[1]!.metadata?.approval, { required: true, approved: false, reviewerId: "on-call" });
});

test("the refused call's body never runs, and the model is shown the refusal", async (t) => {
  t.mock.method(console, "log", () => {});
  const ran: string[] = [];
  const original = refundOrder.execute;
  t.mock.method(refundOrder, "execute", (input: { orderId: string; amountUsd: number }, context: never) => {
    ran.push(input.orderId);
    return original(input, context);
  });
  const { requests } = await withReplay({ exchanges: RECORDED }, () => main(scriptedReviewer(["y", "n"])));
  assert.deepEqual(ran, ["A-17"]);
  assert.equal(
    requests[1]!.view.toolResults[1]!.output,
    '{"approval":"rejected","reason":"Refused by the reviewer."}'
  );
});

test("only an exact y approves: an empty answer refuses", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: ANY_OUTCOME }, () => main(scriptedReviewer(["", "yes"])));
  assert.deepEqual(result.toolResults.map((call) => call.ok), [false, false]);
});

test("with no approveTool handler, every gated call is refused (fail closed)", async () => {
  const { result } = await withReplay({ exchanges: ANY_OUTCOME }, () =>
    runAgent(
      { name: "Refund desk", instructions: "Refund.", model: MODELS.openai, tools: [refundOrder] },
      "Refund order A-17 ($40) and order B-22 ($900)."
    )
  );
  for (const call of result.toolResults) {
    assert.equal(call.ok, false);
    assert.equal(call.error, "Tool approval is required, but no approval handler is configured.");
  }
});

test('approvalRiskThreshold: "medium" also sends a medium-risk tool to the reviewer', async () => {
  const pause = tool({
    name: "pause_subscription",
    description: "Pause a subscription.",
    inputSchema: { subscriptionId: "string" },
    annotations: { risk: "medium" },
    execute: ({ subscriptionId }: { subscriptionId: string }) => ({ subscriptionId, paused: true })
  });
  const run = async (threshold?: "medium") => {
    const asked: string[] = [];
    const exchanges = [
      replyExchange(MODELS.openai, {
        id: "01",
        toolCalls: [{ id: "call_1", name: "pause_subscription", arguments: { subscriptionId: "S-1" } }]
      }),
      replyExchange(MODELS.openai, { id: "02", text: "Done." })
    ];
    await withReplay({ exchanges }, () =>
      runAgent(
        { name: "Subscriptions", instructions: "Pause what you are asked to.", model: MODELS.openai, tools: [pause] },
        "Pause S-1.",
        {
          approveTool: askAPerson(async (question) => {
            asked.push(question);
            return "y";
          }),
          ...(threshold !== undefined ? { approvalRiskThreshold: threshold } : {})
        }
      )
    );
    return asked;
  };
  assert.deepEqual(await run(), [], "at the default threshold (high) a medium-risk tool runs unasked");
  assert.deepEqual(await run("medium"), [
    'Approve pause_subscription {"subscriptionId":"S-1"}? Tool risk is medium; approval threshold is medium. [y/N] '
  ]);
});

test("a handler that throws rejects the run", async () => {
  await assert.rejects(
    withReplay({ exchanges: ANY_OUTCOME.slice(0, 1) }, () =>
      main(async () => {
        throw new Error("reviewer unreachable");
      })
    ),
    /reviewer unreachable/
  );
});
