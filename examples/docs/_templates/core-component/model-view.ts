// Template: the script behind a "What the model sees" block (`<!-- model-view -->`). It runs the
// page's example against the recorded vendor responses and prints what the model received on each
// request, so the page's `output-of` marker re-runs it in CI and the block cannot go stale. Run it
// with the snippet runner's loaders, from the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
// Copy it next to your example as <slug>-model-view.ts, with a test that imports it.
import { withReplay, type ModelRequestView } from "../../_shared/replay-fetch.ts";
import { main as example } from "./smallest-example.ts";

/** The lines a page shows for one request: the system prompt, tools, messages and tool results. */
export function describeView(view: ModelRequestView): string[] {
  return [
    `system: ${view.system}`,
    `tools: ${view.tools.length > 0 ? view.tools.join(", ") : "(none)"}`,
    ...view.messages.map((message) => `${message.role}: ${message.text}`),
    ...view.toolResults.map((result) => `tool result ${result.callId}: ${result.output}`)
  ];
}

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {}; // the example prints its answer; this script prints only the requests
  try {
    const { requests } = await withReplay("openai/tool-call", example);
    return requests.flatMap((request, index) => [
      ...(index > 0 ? [""] : []),
      `request ${index + 1}: ${request.view.model}`,
      ...describeView(request.view)
    ]);
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
