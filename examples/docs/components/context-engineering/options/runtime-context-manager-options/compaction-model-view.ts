// The script behind the "after compaction" model-view block: runs compaction.ts against the recorded
// replies and prints the last request, the first one after the compaction.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { main as example } from "./compaction.ts";
import { COMPACTION } from "./replies.ts";

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {};
  try {
    const { requests } = await withReplay({ exchanges: COMPACTION }, example);
    const view = requests.at(-1)!.view;
    return [
      `request ${requests.length}: ${view.model}`,
      `system: ${view.system}`,
      `tools: ${view.tools.join(", ")}`,
      ...view.messages.map((message) => `${message.role}: ${message.text}`),
      ...view.toolResults.map((r) => `tool result ${r.callId}: ${r.output.slice(0, 60)}...`)
    ];
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
