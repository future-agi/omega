// The command behind the output block of the smallest living-agents example: it runs the example
// against the scripted model its test uses (no key, no network) and prints what the example prints.
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/living/smallest-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { deskResponder, MODEL } from "./desk-replies.ts";
import { main as example } from "./smallest.ts";

export async function main() {
  return withRoutedReplay(MODEL, deskResponder(), () => example(MODEL));
}

if (process.argv[1] === import.meta.filename) await main();
