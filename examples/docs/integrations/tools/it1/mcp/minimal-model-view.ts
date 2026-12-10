// The script behind the MCP page's "What the model sees" block: it runs minimal.ts against the
// recorded replies and prints the tools and tool results the model received on each request.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/tools/it1/mcp/minimal-model-view.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./minimal.ts";
import { SAVE_NOTE } from "./replies.ts";

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {};
  try {
    const { requests } = await withReplay({ exchanges: SAVE_NOTE }, example);
    return requests.flatMap((request, index) => [
      ...(index > 0 ? [""] : []),
      `request ${index + 1}`,
      `tools: ${request.view.tools.join(", ")}`,
      ...request.view.toolResults.map((result) => `tool result ${result.callId}: ${result.output}`)
    ]);
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
