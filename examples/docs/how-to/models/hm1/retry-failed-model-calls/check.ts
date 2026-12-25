// The command behind "Check that it works" on the retry how-to
// (docs/public-docs/how-to/models/retry-failed-model-calls.md). It runs the task against
// recorded OpenAI replies, in OpenAI's own wire format: the first two requests get
// `429 Too Many Requests`, the third gets the answer. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./retry.ts";

/** An OpenAI rate-limit reply, as the Responses API sends it. */
export function rateLimited(url = "https://api.openai.com/v1/responses"): ReplayExchange {
  const error = {
    message: "Rate limit reached for gpt-6-luna.",
    type: "requests",
    code: "rate_limit_exceeded"
  };
  return { request: { method: "POST", url }, response: { status: 429, json: { error } } };
}

export const ANSWER = "Lisbon is the capital of Portugal.";

export const fixture: ReplayFixture = {
  exchanges: [
    rateLimited(),
    rateLimited(),
    replyExchange(MODELS.openai, { text: ANSWER }, { userIncludes: ["capital of Portugal"] })
  ]
};

export async function main() {
  const origRandom = Math.random;
  Math.random = () => 1;
  try {
    const { result, requests } = await withReplay(fixture, task);
    console.log(`requests sent: ${requests.length}`);
    return { result, requests };
  } finally {
    Math.random = origRandom;
  }
}

if (process.argv[1] === import.meta.filename) await main();
