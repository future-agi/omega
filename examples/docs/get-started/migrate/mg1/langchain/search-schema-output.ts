// The output block under "Tool schemas" on the LangChain migration page: search-schema.ts against
// three recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/langchain/search-schema-output.ts
import { withReplay } from "@omega/core/testing";
import { SEARCH } from "./replies.ts";
import { main as example } from "./search-schema.ts";

export async function main() {
  return withReplay({ exchanges: SEARCH }, example);
}

if (process.argv[1] === import.meta.filename) await main();
