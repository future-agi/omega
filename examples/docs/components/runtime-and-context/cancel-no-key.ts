// Run cancel.ts with no API key: the model asks for slow_search; the run is aborted during it, so
// the second exchange is never requested.
import { MODELS } from "../../_shared/models.ts";
import { installReplayFetch, type ReplayExchange, replyExchange } from "@omega/core/testing";
import { main as example } from "./cancel.ts";

export const RECORDED: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "slow_search", arguments: { query: "sandboxing" } }]
  })
];

export async function main() {
  const replay = installReplayFetch({ exchanges: RECORDED });
  try {
    const events = await example();
    replay.assertDone();
    return { events, requests: replay.requests };
  } finally {
    replay.restore();
  }
}

if (process.argv[1] === import.meta.filename) await main();
