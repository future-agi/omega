// The command behind the MCP page's minimal-example output block. It runs minimal.ts against the
// recorded OpenAI replies in replies.ts (no key, no network; the MCP server is a real local
// process) and prints what the example prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/it1/mcp/minimal-output.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./minimal.ts";
import { SAVE_NOTE } from "./replies.ts";

export async function main() {
  return withReplay({ exchanges: SAVE_NOTE }, example);
}

if (process.argv[1] === import.meta.filename) await main();
