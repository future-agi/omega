// The output block under "Port a working graph" on the LangGraph migration page: calculator.ts
// against two recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/langgraph/calculator-output.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./calculator.ts";
import { CALCULATOR } from "./replies.ts";

export async function main() {
  return withReplay({ exchanges: CALCULATOR }, example);
}

if (process.argv[1] === import.meta.filename) await main();
