// The "Check that it works" command of how-to/agents/cancel-a-run: runs the page's main() three
// times against a recorded OpenAI reply that asks for build_report, cancelling it a different way
// each time, and prints how each run ended and how many model requests it sent. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../_shared/models.ts";
import { installReplayFetch, type ReplayExchange, replyExchange } from "@omega/core/testing";
import { main as cancellable } from "./cancel-a-run.ts";

/** The model's first turn: build the Q3 report. The run is cancelled while the tool runs. */
export const ASKS_FOR_REPORT: readonly ReplayExchange[] = [
  replyExchange(MODELS.openai, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "build_report", arguments: { quarter: "Q3" } }]
  }, { tools: ["build_report"], userIncludes: ["Q3 sales report"] })
];

type Case = readonly [label: string, exchanges: readonly ReplayExchange[], run: () => Promise<string>];

export const CASES: readonly Case[] = [
  ["A deadline of 100 ms, while the report builds", ASKS_FOR_REPORT, () => cancellable(new AbortController(), 100)],
  [
    "Stop pressed 100 ms in",
    ASKS_FOR_REPORT,
    () => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 100);
      return cancellable(stop);
    }
  ],
  [
    "Stop pressed before the run starts",
    [],
    () => {
      const stop = new AbortController();
      stop.abort();
      return cancellable(stop);
    }
  ]
];

export async function main() {
  const outcomes = [];
  for (const [label, exchanges, run] of CASES) {
    console.log(`${label}:`);
    const replay = installReplayFetch({ exchanges });
    try {
      const outcome = await run();
      replay.assertDone();
      console.log(`model requests sent: ${replay.requests.length}`);
      outcomes.push({ label, outcome, requests: replay.requests.length });
    } finally {
      replay.restore();
    }
  }
  return outcomes;
}

if (process.argv[1] === import.meta.filename) await main();
