// The command behind the planner example's output block: it runs the example against the recorded
// plan its test uses (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-work/work-agent/planner-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { main as example } from "./planner.ts";
import { MODEL, responder } from "./planner-replies.ts";

export async function main() {
  return withRoutedReplay(MODEL, responder(), () => example(MODEL));
}

if (process.argv[1] === import.meta.filename) await main();
