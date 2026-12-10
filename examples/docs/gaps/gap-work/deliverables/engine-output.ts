// The command behind the doc engine's output block: it runs the example against the recorded
// model turn its test uses (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-work/deliverables/engine-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { main as example } from "./engine.ts";
import { MODEL, responder } from "./replies.ts";

export async function main() {
  return withRoutedReplay(MODEL, responder(), () => example(MODEL));
}

if (process.argv[1] === import.meta.filename) await main();
