// The command behind the Societies page's first output block: smallest-example.ts against two
// recorded OpenAI replies, one per member (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/society/smallest-example-output.ts
import { NO_TOOLS_MEMBER_INSTRUCTION } from "@omega/core";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";

const MODEL = "openai:gpt-4o-mini";

export const RECORDED = [
  replyExchange(
    MODEL,
    { id: "01", text: "1) One writer at a time [sqlite.org/lockingv3.html]\n2) WAL readers keep reading [sqlite.org/wal.html]" },
    {
      system: "You are agent ana. Complete subtask research: Find two facts about SQLite writers. " +
        `Your role in this society: researcher (gathers facts from primary sources). ${NO_TOOLS_MEMBER_INSTRUCTION} You cannot ask other members in this run: askMember is off.`
    }
  ),
  replyExchange(
    MODEL,
    { id: "02", text: "Both facts are supported by the cited pages." },
    {
      system: "You are agent cy. Complete subtask review: Check each fact. " +
        `Your role in this society: reviewer (checks claims for errors and gaps). ${NO_TOOLS_MEMBER_INSTRUCTION} ` +
        // Society learning is on by default: cy finishes nothing in the first wave, scores 0 and is flagged to specialize.
        "Society learning specialization: focus on review. You cannot ask other members in this run: askMember is off.",
      userIncludes: ["One writer at a time"]
    }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
