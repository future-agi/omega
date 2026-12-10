// The output block under "Streaming" on the LangGraph migration page: stream.ts against two recorded
// OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/langgraph/stream-output.ts
import { withReplay } from "@omega/core/testing";
import { jokeRun } from "./replies.ts";
import { main as example } from "./stream.ts";

export async function main() {
  return withReplay({ exchanges: jokeRun() }, example);
}

if (process.argv[1] === import.meta.filename) await main();
