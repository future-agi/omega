// The command behind "Check that it works" on the fallback how-to
// (docs/public-docs/how-to/models/fall-back-between-models.md). It runs the task against recorded
// replies in each vendor's own wire format: OpenAI answers `503 Service Unavailable`, then
// Anthropic answers the same question. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayExchange, type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { main as task } from "./fallback.ts";

/** An error reply from OpenAI's Responses API with the given status. */
export function openaiFailure(status: number): ReplayExchange {
  const message = status === 429 ? "Rate limit reached for gpt-4o-mini." : "Service unavailable.";
  return {
    request: { method: "POST", url: "https://api.openai.com/v1/responses" },
    response: { status, json: { error: { message } } }
  };
}

export const ANSWER = "Open Settings, choose Security, then Reset password.";

export const backupAnswers: ReplayExchange = replyExchange(MODELS.anthropic, { text: ANSWER }, {
  userIncludes: ["reset my password"]
});

export const fixture: ReplayFixture = { exchanges: [openaiFailure(503), backupAnswers] };

export async function main() {
  const { result, requests } = await withReplay(fixture, task);
  console.log(`requests: ${requests.map((request) => new URL(request.url).host).join(", ")}`);
  return { ...result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
