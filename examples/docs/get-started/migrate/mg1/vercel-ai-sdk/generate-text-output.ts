// The output block under "Port a working agent" on the Vercel AI SDK migration page: generate-text.ts
// against two recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/vercel-ai-sdk/generate-text-output.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./generate-text.ts";
import { WEATHER } from "./replies.ts";

export async function main() {
  return withReplay({ exchanges: WEATHER }, example);
}

if (process.argv[1] === import.meta.filename) await main();
