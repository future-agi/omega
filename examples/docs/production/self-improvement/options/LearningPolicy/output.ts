// The commands behind the LearningPolicy output blocks: runs one example of this folder against
// recorded OpenAI replies (two model calls per run). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> mode
import { withReplay } from "@omega/core/testing";
import { twoToolReplies } from "../../replies.ts";
import { main as minConfidence } from "./min-confidence.ts";
import { main as mode } from "./mode.ts";
import { main as promoteAfter } from "./promote-after.ts";
import { main as reviewRequiredFor } from "./review-required-for.ts";
import { main as scopes } from "./scopes.ts";

/** Each example and how many runs it makes. */
export const EXAMPLES: Record<string, { run: () => Promise<unknown>; runs: number }> = {
  "mode": { run: mode, runs: 4 },
  "min-confidence": { run: minConfidence, runs: 3 },
  "scopes": { run: scopes, runs: 4 },
  "review-required-for": { run: reviewRequiredFor, runs: 3 },
  "promote-after": { run: promoteAfter, runs: 2 }
};

export async function main(name = process.argv[2] ?? "mode") {
  const example = EXAMPLES[name];
  if (example === undefined) throw new Error(`Unknown example ${name}: ${Object.keys(EXAMPLES).join(", ")}`);
  const exchanges = Array.from({ length: example.runs }, (_, index) => twoToolReplies(String(index + 1))).flat();
  return withReplay({ exchanges }, example.run);
}

if (process.argv[1] === import.meta.filename) await main();
