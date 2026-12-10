// The command behind the output block of the three-deploys example: it runs the example against the
// scripted model its test uses (no key, no network) and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-learn/living/three-deploys-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { deskResponder, MODEL } from "./desk-replies.ts";
import { main as example } from "./three-deploys.ts";

export async function main() {
  const { result, requests } = await withRoutedReplay(MODEL, deskResponder(), () => example(MODEL));
  return { result, requests };
}

if (process.argv[1] === import.meta.filename) await main();
