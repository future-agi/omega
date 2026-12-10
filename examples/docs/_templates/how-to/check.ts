// Template: the command behind a how-to's "Check that it works" block. It runs the task under
// recorded responses built in the vendor's wire format and prints what the task prints, so the
// page's `output-of` marker re-runs it in CI. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./steps.ts";

/** The model's two turns: call lookup_price, then answer from its result. */
export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "lookup_price", arguments: { item: "widget" } }]
    }, { tools: ["lookup_price"], userIncludes: ["one widget"] }),
    replyExchange(MODELS.openai, { id: "02", text: "One widget costs $10." }, {
      toolResultIncludes: ['"price":10']
    })
  ]
};

export async function main() {
  const { result } = await withReplay(fixture, task);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
