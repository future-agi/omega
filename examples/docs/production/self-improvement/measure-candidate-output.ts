// The command behind the measure-candidate output block: runs measure-candidate.ts against six
// recorded OpenAI replies, three for the current spec and three for the changed one. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./measure-candidate.ts";

const answer = (id: string, text: string) => replyExchange(MODELS.openai, { id, text });

export const RECORDED: readonly ReplayExchange[] = [
  answer("b1", "Sorry it was late. A refund is on its way."),
  answer("b2", "Sorry about the mug. I have refunded it."),
  answer("b3", "You will get the second charge back in 5 days."),
  answer("c1", "Sorry it was late. What is your order id?"),
  answer("c2", "Sorry about the mug. Please send your order id."),
  answer("c3", "I can fix that. Which order id was charged twice?")
];

export async function main() {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, example);
  return { ...result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
