// The command behind the "Run read-only tools in parallel" page's check: the example against two
// recorded OpenAI replies (no key, no network). The model asks for three fetches and a save in one
// turn, then answers.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/run-read-only-tools-in-parallel-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./run-read-only-tools-in-parallel.ts";

const MODEL = "openai:gpt-4o-mini";

export const RECORDED = [
  replyExchange(
    MODEL,
    {
      id: "01",
      toolCalls: [
        { id: "fetch_1", name: "fetch_page", arguments: { path: "/install" } },
        { id: "fetch_2", name: "fetch_page", arguments: { path: "/quickstart" } },
        { id: "fetch_3", name: "fetch_page", arguments: { path: "/tools" } },
        { id: "save_1", name: "save_summary", arguments: { text: "Install, run the quickstart, add tools." } }
      ]
    },
    { tools: ["fetch_page", "save_summary"] }
  ),
  replyExchange(MODEL, { id: "02", text: "I read three pages and saved a summary." })
];

export async function main(toolConcurrency?: number) {
  return withReplay({ exchanges: RECORDED }, () => example(toolConcurrency));
}

if (process.argv[1] === import.meta.filename) await main();
