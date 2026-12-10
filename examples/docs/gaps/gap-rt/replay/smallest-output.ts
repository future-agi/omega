// The command behind the replay page's smallest output block. A stand-in model
// (shared/stand-in-model.ts) answers the first turn and holds the second open until it is
// interrupted. No key, no network. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-rt/replay/smallest-output.ts
import { lastUserText, withStandInModel } from "../shared/stand-in-model.ts";
import { main as smallest } from "./smallest.ts";

export const MODEL = "openai:gpt-4o-mini";

export async function main() {
  return withStandInModel(
    MODEL,
    (view) => (lastUserText(view).includes("order 90") ? "hold" : { text: "Order 88 ships tomorrow." }),
    smallest
  );
}

if (process.argv[1] === import.meta.filename) await main();
