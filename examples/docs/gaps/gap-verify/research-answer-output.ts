// The command behind the output block of the research-answer how-to: it runs the example against the
// recorded replies its test uses (no key, no network) and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-verify/research-answer-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { MODEL, responder } from "./research-answer-replies.ts";
import { main as example } from "./research-answer.ts";

export async function main() {
  const { result } = await withRoutedReplay(MODEL, responder(), () => example(MODEL));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
