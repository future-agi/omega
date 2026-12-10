// The commands behind the trace-learning output blocks: three recorded runs, then one example.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> select
import { withReplay } from "@omega/core/testing";
import { main as trend } from "../OmegaTraceTrendLearningOptions/trend.ts";
import { twoToolReplies } from "../../replies.ts";
import { main as label } from "./label.ts";
import { main as select } from "./select.ts";

export const EXAMPLES: Record<string, () => Promise<unknown>> = { select, label, trend };

export async function main(name = process.argv[2] ?? "select") {
  const example = EXAMPLES[name];
  if (example === undefined) throw new Error(`Unknown example ${name}: ${Object.keys(EXAMPLES).join(", ")}`);
  return withReplay({ exchanges: ["1", "2", "3"].flatMap(twoToolReplies) }, example);
}

if (process.argv[1] === import.meta.filename) await main();
