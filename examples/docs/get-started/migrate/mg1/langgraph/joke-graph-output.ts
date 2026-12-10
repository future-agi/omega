// The output block under "Graphs, nodes and edges" on the LangGraph migration page: joke-graph.ts
// against two recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/langgraph/joke-graph-output.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./joke-graph.ts";
import { jokeRun } from "./replies.ts";

export async function main() {
  return withReplay({ exchanges: jokeRun() }, example);
}

if (process.argv[1] === import.meta.filename) await main();
