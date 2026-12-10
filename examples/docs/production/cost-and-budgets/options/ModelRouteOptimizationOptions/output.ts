// The commands behind the route-policy output blocks: runs one route example against the recorded
// router replies. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> thresholds
import { withRouterReplies } from "../../router-replies.ts";
import { main as filter } from "../ModelRoutePolicyRecordFilter/filter.ts";
import { main as save } from "../ModelRoutePolicyCreateInput/save.ts";
import { main as review } from "../ModelRoutePolicyReviewInput/review.ts";
import { main as thresholds } from "./thresholds.ts";

export const EXAMPLES: Record<string, { run: () => Promise<unknown>; batches: number }> = {
  thresholds: { run: thresholds, batches: 1 },
  save: { run: save, batches: 1 },
  review: { run: review, batches: 2 },
  filter: { run: filter, batches: 1 }
};

export async function main(name = process.argv[2] ?? "thresholds") {
  const example = EXAMPLES[name];
  if (example === undefined) throw new Error(`Unknown example ${name}: ${Object.keys(EXAMPLES).join(", ")}`);
  return withRouterReplies(example.run, example.batches);
}

if (process.argv[1] === import.meta.filename) await main();
