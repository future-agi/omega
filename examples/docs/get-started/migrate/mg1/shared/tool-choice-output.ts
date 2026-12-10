// The output block under "Tool choice" on the Vercel AI SDK migration page: tool-choice.ts against two
// recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/shared/tool-choice-output.ts
import { withReplay } from "@omega/core/testing";
import { TRIP } from "./replies.ts";
import { main as example } from "./tool-choice.ts";

export async function main() {
  return withReplay({ exchanges: TRIP }, example);
}

if (process.argv[1] === import.meta.filename) await main();
