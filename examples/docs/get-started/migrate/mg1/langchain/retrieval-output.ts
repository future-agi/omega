// The output block under "Retrieval" on the LangChain migration page: retrieval.ts against two
// recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/langchain/retrieval-output.ts
import { withReplay } from "@omega/core/testing";
import { RETRIEVAL } from "./replies.ts";
import { main as example } from "./retrieval.ts";

export async function main() {
  return withReplay({ exchanges: RETRIEVAL }, example);
}

if (process.argv[1] === import.meta.filename) await main();
