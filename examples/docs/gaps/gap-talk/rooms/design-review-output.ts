// The command behind the output block of the design-review example: it runs the example against the
// recorded replies its test uses (no key, no network) and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-talk/rooms/design-review-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { MODEL, responder } from "./design-review-replies.ts";
import { main as example } from "./design-review.ts";

export async function main() {
  const { result } = await withRoutedReplay(MODEL, responder(), () => example(MODEL));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
