// Run max-tool-calls.ts with no API key: the model plans two charges in one turn, then answers.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./max-tool-calls.ts";

const chargeCall = (id: string) => ({ id, name: "charge_card", arguments: { amount: 20 } });

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, { id: "01", toolCalls: [chargeCall("call_01"), chargeCall("call_02")] }),
  replyExchange(MODELS.openai, { id: "02", text: "Charged 20 once." })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
