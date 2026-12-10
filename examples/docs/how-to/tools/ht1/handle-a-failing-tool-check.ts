// The command behind "Check that it works" on the how-to "Handle a failing tool". It runs the
// how-to's agent against three recorded OpenAI turns: a get_order call with an id the tool throws on,
// a call with the corrected id, and the answer. It prints what the how-to prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/handle-a-failing-tool-check.ts
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./handle-a-failing-tool.ts";

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [{ id: "call_1", name: "get_order", arguments: { orderId: "1001" } }]
    }, { tools: ["get_order"], userIncludes: ["order 1001"] }),
    replyExchange(MODELS.openai, {
      id: "02",
      toolCalls: [{ id: "call_2", name: "get_order", arguments: { orderId: "A-1001" } }]
    }, { toolResultIncludes: ["Order ids look like A-1001."] }),
    replyExchange(MODELS.openai, { id: "03", text: "Order A-1001 has shipped." }, {
      toolResultIncludes: ['"status":"shipped"']
    })
  ]
};

/** Runs the task, then prints what the model was sent as the failed call's result. */
export async function main() {
  const run = await withReplay(fixture, task);
  const [sent] = run.requests[1]!.view.toolResults;
  console.log(`sent to the model for ${sent!.callId}: ${sent!.output}`);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
