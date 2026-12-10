// Run tool-output.ts with no API key, with and without the projection, and print the tool result
// the model received on its second request each time.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./tool-output.ts";

export const recorded = (): readonly ReplayExchange[] => [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "lookup_customer", arguments: { customerId: "C-7" } }]
  }),
  replyExchange(MODELS.openai, { id: "02", text: "Customer C-7 is on the pro plan." })
];

export async function main() {
  const seen: Record<string, string> = {};
  for (const project of [false, true]) {
    const { requests } = await withReplay({ exchanges: recorded() }, () => example(project));
    const output = requests[1]!.view.toolResults[0]!.output;
    seen[project ? "with" : "without"] = output;
    console.log(`${project ? "with projectResultForModel" : "without"}: ${output}`);
  }
  return seen;
}

if (process.argv[1] === import.meta.filename) await main();
