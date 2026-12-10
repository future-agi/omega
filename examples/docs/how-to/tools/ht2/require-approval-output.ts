// The command behind the "Require approval" page's check: require-approval.ts against two recorded
// OpenAI replies (no key, no network), with a reviewer who answers "y" and then "n". It prints the
// two questions with their answers, as they appear in a terminal, then what the example prints.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/require-approval-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./require-approval.ts";

const MODEL = "openai:gpt-4o-mini";

/** The model asks for both refunds in one turn, then reports what came back. */
export const RECORDED = [
  replyExchange(
    MODEL,
    {
      id: "01",
      toolCalls: [
        { id: "call_a17", name: "refund_order", arguments: { orderId: "A-17", amountUsd: 40 } },
        { id: "call_b22", name: "refund_order", arguments: { orderId: "B-22", amountUsd: 900 } }
      ]
    },
    { tools: ["refund_order"], userIncludes: ["A-17", "B-22"] }
  ),
  replyExchange(
    MODEL,
    { id: "02", text: "Refunded $40 on A-17; the $900 refund on B-22 was refused by the reviewer." },
    { toolResultIncludes: ['"refundedUsd":40', '"approval":"rejected"'] }
  )
];

/** A reviewer who types these answers, in order. Each question and answer is printed. */
export function scriptedReviewer(answers: readonly string[]) {
  const queue = [...answers];
  return async (question: string) => {
    const answer = queue.shift() ?? "";
    console.log(`${question}${answer}`);
    return answer;
  };
}

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => example(scriptedReviewer(["y", "n"])));
}

if (process.argv[1] === import.meta.filename) await main();
