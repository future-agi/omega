// The command behind the Tools page's failure output block. The recorded model asks for four calls in
// one turn; this script runs failure.ts against those replies and prints, for each call, what the
// caller gets back and what the model is sent. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/tools/failure-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./failure.ts";

const MODEL = "openai:gpt-4o-mini";

export const RECORDED = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [
      { id: "call_1", name: "get_order", arguments: { orderId: 42 } },
      { id: "call_2", name: "get_order", arguments: { orderId: "A-404" } },
      { id: "call_3", name: "refund_order", arguments: { orderId: "A-1" } },
      { id: "call_4", name: "get_order", arguments: { orderId: "A-1" } }
    ]
  }),
  replyExchange(MODEL, { id: "02", text: "A-1 has shipped. I could not refund it or find the others." })
];

export async function main() {
  const print = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => lines.push(args.join(" "));
  try {
    const { requests } = await withReplay({ exchanges: RECORDED }, example);
    lines.push("", "the model is sent:");
    for (const output of requests[1]!.view.toolResults) lines.push(`${output.callId} ${output.output}`);
  } finally {
    console.log = print;
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
