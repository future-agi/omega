// The command behind the output block of the gate-modes example: it runs the example against the
// scripted model its test uses (no key, no network) and prints what the example prints.
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/release/decisions-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { main as example } from "./decisions.ts";
import { openaiResponder } from "./nightly-replies.ts";

export async function main() {
  return withRoutedReplay("openai:gpt-4o-mini", openaiResponder(), () => example());
}

if (process.argv[1] === import.meta.filename) await main();
