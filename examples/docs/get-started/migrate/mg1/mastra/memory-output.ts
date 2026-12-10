// The output block under "Memory" on the Mastra migration page: memory.ts against three recorded
// OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/mastra/memory-output.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./memory.ts";
import { MEMORY } from "./replies.ts";

export async function main() {
  return withReplay({ exchanges: MEMORY }, example);
}

if (process.argv[1] === import.meta.filename) await main();
