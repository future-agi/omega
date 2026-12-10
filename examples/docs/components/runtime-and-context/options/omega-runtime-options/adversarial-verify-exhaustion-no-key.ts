// Run adversarial-verify-exhaustion.ts with no API key. Each run: the agent answers $35, the
// verifier refutes it, the agent answers $35 again, and the verifier refutes that too. Then
// `fail_closed` throws, while `deliver_refuted` first goes back to work twice (the default
// continueOnRefutation, maxContinuations 2), is refuted each time, and delivers the last answer.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./adversarial-verify-exhaustion.ts";

const answer = (id: string, expect?: { userIncludes: string[] }) =>
  replyExchange(MODELS.openai, { id, text: "The total is $35." }, expect);
const retry = { userIncludes: ["The total leaves out the $7 shipping."] };
const keepWorking = { userIncludes: ["still finds your solution WRONG or INCOMPLETE after your repair: The total leaves out the $7 shipping."] };

export const RECORDED: readonly ReplayExchange[] = [
  answer("01"),
  answer("02", retry),
  answer("03"),
  answer("04", retry),
  answer("05", keepWorking),
  answer("06", keepWorking)
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
