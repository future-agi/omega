// The output block under "Time travel" on the LangGraph migration page: time-travel.ts against three
// recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/langgraph/time-travel-output.ts
import { withReplay } from "@omega/core/testing";
import { TIME_TRAVEL } from "./replies.ts";
import { main as example } from "./time-travel.ts";

export async function main() {
  return withReplay({ exchanges: TIME_TRAVEL }, example);
}

if (process.argv[1] === import.meta.filename) await main();
