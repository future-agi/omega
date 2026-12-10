// The command behind "Check that it works" on the how-to "Define a validated tool". It runs the
// how-to's agent against two recorded OpenAI turns: the first asks for quote_order with a sku the
// schema does not allow, the second asks again with a valid one. It prints what the how-to prints.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/define-a-validated-tool-check.ts
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./define-a-validated-tool.ts";

/** Turn 1 capitalises the sku; turn 2 retries in lower case; turn 3 answers from the result. */
export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "quote_order", arguments: { sku: "Widget", quantity: 3 } }]
    }, { tools: ["quote_order"], userIncludes: ["3 Widgets"] }),
    replyExchange(MODELS.openai, {
      id: "02",
      toolCalls: [{ id: "call_2", name: "quote_order", arguments: { sku: "widget", quantity: 3 } }]
    }, { toolResultIncludes: ["input.sku must be one of"] }),
    replyExchange(MODELS.openai, { id: "03", text: "Three widgets cost $37.50." }, {
      toolResultIncludes: ['"totalUsd":37.5']
    })
  ]
};

export async function main() {
  return withReplay(fixture, task);
}

if (process.argv[1] === import.meta.filename) await main();
