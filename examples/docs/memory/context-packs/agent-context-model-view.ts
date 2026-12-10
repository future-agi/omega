// The script behind the page's "What the model sees" block: runs agent-context.ts against the
// recorded reply and prints the request the model received, with the random record ids and the
// pack's version hash replaced by stable placeholders. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { main as example } from "./agent-context.ts";
import { stableIds } from "./build-pack-output.ts";
import { REFUND_DESK } from "./replies.ts";

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {}; // the example prints its answer; this script prints only the request
  try {
    const { requests } = await withReplay({ exchanges: REFUND_DESK }, example);
    const view = requests[0]!.view;
    return stableIds([
      `request 1: ${view.model}`,
      "system:",
      ...view.system.split("\n"),
      `tools: ${view.tools.length > 0 ? view.tools.join(", ") : "(none)"}`,
      ...view.messages.map((message) => `${message.role}: ${message.text}`)
    ]);
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
