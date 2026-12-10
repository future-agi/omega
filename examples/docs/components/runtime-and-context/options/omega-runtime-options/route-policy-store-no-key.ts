// Run route-policy-store.ts with no API key. OpenAI answers 503 on every call it gets, and Anthropic
// answers. Prints the recommendation, then which vendor each of the last two runs called.
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, vendorEndpoint, withReplay } from "@omega/core/testing";
import { main as example } from "./route-policy-store.ts";

const openaiDown: ReplayExchange = {
  request: { method: "POST", url: vendorEndpoint(MODELS.openai).url },
  response: { status: 503, json: { error: { message: "The server is overloaded.", type: "server_error" } } }
};
const anthropicAnswers = (id: string) => replyExchange(MODELS.anthropic, { id, text: "Yes, from 9 to 6." });

export const RECORDED: readonly ReplayExchange[] = [
  openaiDown, anthropicAnswers("01"),
  openaiDown, anthropicAnswers("02"),
  openaiDown, anthropicAnswers("03"),
  openaiDown, anthropicAnswers("04"), // the candidate policy is not applied
  anthropicAnswers("05") // the promoted policy is
];

export async function main() {
  const { result, requests } = await withReplay({ exchanges: RECORDED }, example);
  const vendor = (index: number) => new URL(requests[index]!.url).hostname.split(".").at(-2);
  console.log(`candidate policy: ${vendor(6)}, ${vendor(7)}`);
  console.log(`promoted policy:  ${vendor(8)}`);
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
