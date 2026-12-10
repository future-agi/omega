// Run run-signal-and-journal.ts with no API key. The run with only an aborted option signal sends
// nothing. The input-signal run charges and answers. The journaled run charges, then OpenAI fails;
// its retry is asked for the same call, which the journal replays, and then answers.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { main as example } from "./run-signal-and-journal.ts";

const charge = (id: string): ReplayExchange =>
  replyExchange(MODELS.openai, { id, toolCalls: [{ id: "call_01", name: "charge_card", arguments: { amountUsd: 20 } }] });
const confirm = (id: string): ReplayExchange => replyExchange(MODELS.openai, { id, text: "Charged 20 dollars." });
const vendorError: ReplayExchange = {
  request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
  response: { status: 400, json: { error: { message: "bad request", type: "invalid_request_error" } } }
};

export const RECORDED: readonly ReplayExchange[] = [
  charge("01"), confirm("02"), // input signal wins
  charge("03"), vendorError, // first journaled try
  charge("05"), confirm("06") // retry: the charge is replayed
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
