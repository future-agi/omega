// The command behind the output block of the smallest example: it runs the example against the
// recorded coder replies its test uses (no key, no network) and prints what the example prints.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-evolve/smallest-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { MODEL, responder } from "./smallest-replies.ts";
import { main as example } from "./smallest.ts";

export async function main() {
  const { result } = await withRoutedReplay(MODEL, responder(), () => example(MODEL));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
