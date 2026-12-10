// The "Check that it works" command of how-to/agents/limit-turns-and-tool-calls: runs the page's
// main() against four recorded conversations, in OpenAI's Responses wire format, and prints what each
// run reports. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { main as limitedRun } from "./limit-turns-and-tool-calls.ts";

export const ANSWER = "Open Settings > API keys and choose Rotate.";
const FINAL = { body: { tool_choice: "none" } } as const;

let next = 0;
function searches(count: number, expect?: typeof FINAL): ReplayExchange {
  const id = String((next += 1)).padStart(2, "0");
  const toolCalls = Array.from({ length: count }, (_, index) => ({
    id: `call_${id}_${index}`,
    name: "search_docs",
    arguments: { query: `rotate key ${id}.${index}` }
  }));
  return replyExchange(MODELS.openai, { id, toolCalls }, expect);
}

function answer(expect?: typeof FINAL): ReplayExchange {
  next += 1;
  return replyExchange(MODELS.openai, { id: String(next).padStart(2, "0"), text: ANSWER }, expect);
}

/** Each case: what the model does, and the replies that make it do that. */
export const CASES: readonly (readonly [string, readonly ReplayExchange[]])[] = [
  ["The model searches once, then answers", [searches(1), answer()]],
  ["The model searches once per turn and never stops", [searches(1), searches(1), searches(1), answer(FINAL)]],
  ["The model asks for three searches per turn", [searches(3), searches(3), answer(FINAL)]],
  [
    "The model calls a tool even when told to answer",
    [searches(1), searches(1), searches(1), searches(1, FINAL), searches(1, FINAL)]
  ]
];

export async function main() {
  const outcomes = [];
  for (const [label, exchanges] of CASES) {
    console.log(`${label}:`);
    const { result, requests } = await withReplay({ exchanges }, () => limitedRun());
    outcomes.push({ label, outcome: result, requests });
  }
  return outcomes;
}

if (process.argv[1] === import.meta.filename) await main();
