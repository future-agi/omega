// The output block under "Agents" on the Vercel AI SDK migration page: agent-class.ts against four
// recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/vercel-ai-sdk/agent-class-output.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./agent-class.ts";
import { twoForecasts } from "./replies.ts";

export async function main() {
  return withReplay({ exchanges: twoForecasts() }, example);
}

if (process.argv[1] === import.meta.filename) await main();
