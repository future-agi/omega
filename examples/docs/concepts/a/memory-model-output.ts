// The command behind the memory-model page's output block. It runs memory-model.ts against three
// recorded OpenAI replies (no key, no network) and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/a/memory-model-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./memory-model.ts";

const MODEL = "openai:gpt-4o-mini";

/** One answer per run: Ana's, Bo's, and the run with no user. */
export const RECORDED = [
  replyExchange(MODEL, { id: "01", text: "An aisle seat, as you prefer." }),
  replyExchange(MODEL, { id: "02", text: "Do you prefer an aisle or a window?" }),
  replyExchange(MODEL, { id: "03", text: "Do you prefer an aisle or a window?" })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
