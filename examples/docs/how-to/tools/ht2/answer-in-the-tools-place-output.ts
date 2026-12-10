// The command behind "Answer in the tool's place" on the "Require approval" page. A reviewer
// handler answers a gated call with text (`response`), then a call with data (`result`), then
// sends a response over the 16 KiB limit. The model's turns are recorded OpenAI responses, so no
// key and no network are needed. It prints each decision and the tool message the model read.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/answer-in-the-tools-place-output.ts
import { runAgent, tool, type ToolApprovalDecision, type ToolApprovalRequest } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";

const MODEL = "openai:gpt-4o-mini";

export const refundOrder = tool({
  name: "refund_order",
  description: "Refund an order to the customer's card.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  annotations: { risk: "high", approval: { mode: "always", reason: "Refunds move money." } },
  execute: ({ orderId, amountUsd }: { orderId: string; amountUsd: number }) => ({ orderId, refundedUsd: amountUsd })
});

/** One decision per order id: answer in the tool's place, or fail the 16 KiB limit. */
export const decisions: Record<string, ToolApprovalDecision> = {
  "A-1": { approved: false, response: "Refunds over $100 go to a manager. Tell the customer to expect a call." },
  "B-2": { approved: false, result: { orderId: "B-2", refundedUsd: 0, status: "queued for manager" } },
  "C-3": { approved: false, response: "x".repeat(16 * 1024 + 1) }
};

const turn = (id: string, orderId: string) =>
  replyExchange(MODEL, {
    id, toolCalls: [{ id: `call_${id}`, name: "refund_order", arguments: { orderId, amountUsd: 500 } }]
  }, { tools: ["refund_order"] });

export const RECORDED = [
  turn("01", "A-1"), replyExchange(MODEL, { id: "02", text: "A manager will call you." }),
  turn("03", "B-2"), replyExchange(MODEL, { id: "04", text: "Your refund is queued." }),
  turn("05", "C-3"), replyExchange(MODEL, { id: "06", text: "The reviewer's answer was refused." })
];

export async function main() {
  const lines: string[] = [];
  const { requests } = await withReplay({ exchanges: RECORDED }, async () => {
    for (const orderId of Object.keys(decisions)) {
      await runAgent(
        { name: "Refund desk", instructions: "Refund what you are asked to.", model: MODEL, tools: [refundOrder] },
        `Refund order ${orderId}.`,
        {
          approveTool: async (request: ToolApprovalRequest) => {
            const decision = decisions[String((request.arguments as { orderId: string }).orderId)]!;
            const shown = "response" in decision && typeof decision.response === "string" && decision.response.length > 100
              ? { ...decision, response: `<${decision.response.length} characters>` } : decision;
            lines.push(`reviewer -> ${JSON.stringify(shown)}`);
            return decision;
          }
        }
      );
    }
  });
  lines.push("tool messages the model read:");
  for (const request of requests) {
    for (const result of request.view.toolResults) lines.push(`  ${result.output}`);
  }
  for (const line of lines) console.log(line);
  return { lines, requests };
}

if (process.argv[1] === import.meta.filename) await main();
