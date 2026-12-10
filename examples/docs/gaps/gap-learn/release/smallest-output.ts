// The command behind the output block of the smallest release-operations example, against the
// scripted model its test uses (no key, no network).
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/release/smallest-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { openaiResponder } from "./nightly-replies.ts";
import { main as example } from "./smallest.ts";

export async function main() {
  return withRoutedReplay("openai:gpt-4o-mini", openaiResponder(), () => example());
}

if (process.argv[1] === import.meta.filename) await main();
