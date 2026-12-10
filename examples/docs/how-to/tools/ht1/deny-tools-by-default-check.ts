// The command behind "Check that it works" on the how-to "Deny tools by default". It runs the
// how-to's agent against two recorded OpenAI turns: one that calls all three tools at once, and the
// answer. It prints what the how-to prints, then what the model was sent for each call. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht1/deny-tools-by-default-check.ts
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./deny-tools-by-default.ts";

export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, {
      id: "01",
      toolCalls: [
        { id: "call_1", name: "search_docs", arguments: { query: "can't log in" } },
        { id: "call_2", name: "open_ticket", arguments: { summary: "User cannot log in." } },
        { id: "call_3", name: "delete_account", arguments: { accountId: "A-7" } }
      ]
    }, { tools: ["search_docs", "open_ticket", "delete_account"] }),
    replyExchange(MODELS.openai, {
      id: "02",
      text: "See Reset your password. Ticket T-1 is open; deleting A-7 needs a person."
    }, { toolResultIncludes: ["pre-action authorization denied"] })
  ]
};

export async function main() {
  const run = await withReplay(fixture, task);
  console.log("");
  console.log("the model is sent:");
  for (const sent of run.requests[1]!.view.toolResults) console.log(`${sent.callId} ${sent.output}`);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
