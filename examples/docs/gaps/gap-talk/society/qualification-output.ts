// The command behind the output block of the qualification example: it runs the example against the
// recorded turns its test uses (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-talk/society/qualification-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { MODEL, responder } from "./qualification-replies.ts";
import { main as example } from "./qualification.ts";

export async function main() {
  const { result } = await withRoutedReplay(MODEL, responder(), () => example(MODEL));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
