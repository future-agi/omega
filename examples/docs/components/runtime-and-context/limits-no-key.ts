// Run limits.ts with no API key against a model that asks for ping on every request.
import { MODELS } from "../../_shared/models.ts";
import { installReplayFetch, type ReplayExchange, replyExchange } from "@omega/core/testing";
import { main as example } from "./limits.ts";

const pingAgain = (id: string): ReplayExchange =>
  replyExchange(MODELS.openai, { id, toolCalls: [{ id: `call_${id}`, name: "ping", arguments: {} }] });

export const RECORDED: readonly ReplayExchange[] = [pingAgain("01"), pingAgain("02"), pingAgain("03")];

export async function main() {
  const replay = installReplayFetch({ exchanges: RECORDED });
  try {
    const outcome = await example();
    replay.assertDone();
    for (const [n, request] of replay.requests.entries()) {
      console.log(`request ${n + 1}: tool_choice ${JSON.stringify(request.body.tool_choice ?? "auto")}`);
    }
    return { outcome, requests: replay.requests };
  } finally {
    replay.restore();
  }
}

if (process.argv[1] === import.meta.filename) await main();
