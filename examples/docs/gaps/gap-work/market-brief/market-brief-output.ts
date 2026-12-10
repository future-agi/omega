// The command behind the market brief's output block: it runs the example against the recorded
// model turns and source pages its test uses (no key, no network) and prints what it prints.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-work/market-brief/market-brief-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { main as example } from "./market-brief.ts";
import { MODEL, capture, responder } from "./replies.ts";

export async function main() {
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => example(capture));
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
