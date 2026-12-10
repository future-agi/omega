// The command behind the output block of the protocol example: it runs the example against the
// recorded replies of the lessons example (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-talk/evals/protocol-output.ts
import { withRoutedReplay } from "@omega/core/testing";
import { MODEL, responder } from "../lessons/lessons-replies.ts";
import { main as example } from "./protocol.ts";

export async function main() {
  const { result } = await withRoutedReplay(MODEL, responder(), () => example(MODEL));
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
