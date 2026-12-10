// The output block under "Supervisors and swarms" on the LangGraph migration page: supervisor.ts
// against seven recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/langgraph/supervisor-output.ts
import { withReplay } from "@omega/core/testing";
import { SUPERVISED } from "./replies.ts";
import { main as example } from "./supervisor.ts";

export async function main() {
  return withReplay({ exchanges: SUPERVISED }, () => example());
}

if (process.argv[1] === import.meta.filename) await main();
