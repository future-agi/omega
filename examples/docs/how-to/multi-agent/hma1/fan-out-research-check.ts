// The command behind "Check that it works" on "Fan out research": the workflow against recorded
// OpenAI replies (no key, no network). The two researchers call the model in the same superstep, so
// each reply is picked by the system prompt the request carries, not by arrival order.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/fan-out-research-check.ts
import { type ModelRequestView, type ReplyOptions, withRoutedReplay } from "@omega/core/testing";
import { advocate, main as research, skeptic } from "./fan-out-research.ts";

export const MODEL = "openai:gpt-4o-mini";

export const ANSWERS: Readonly<Record<string, string>> = {
  [advocate.spec.instructions]: "SQLite removes a server to run, and queued jobs survive restarts on local disk.",
  [skeptic.spec.instructions]: "Many workers claiming jobs will queue on SQLite's single write lock."
};

/** Each researcher's turn, picked by its instructions. */
export function researcherTurn(view: ModelRequestView): ReplyOptions {
  const text = ANSWERS[view.system];
  if (text === undefined) throw new Error(`no recorded reply for the system prompt ${JSON.stringify(view.system)}`);
  return { text };
}

export async function main() {
  return withRoutedReplay(MODEL, researcherTurn, () => research());
}

if (process.argv[1] === import.meta.filename) await main();
