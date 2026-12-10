// The command behind the media stub example's output block: it runs the example against the
// recorded art direction its test uses (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-work/media/stub-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { MODEL, responder } from "./replies.ts";
import { main as example } from "./stub.ts";

export async function main() {
  return withRoutedReplay(MODEL, responder(), () => example(MODEL));
}

if (process.argv[1] === import.meta.filename) await main();
