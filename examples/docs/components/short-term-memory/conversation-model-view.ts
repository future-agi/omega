// The script behind the page's "What the model sees" block: runs conversation.ts against the recorded
// replies and prints what the model received on each request. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay, type ModelRequestView } from "@omega/core/testing";
import { main as example } from "./conversation.ts";
import { CONVERSATION } from "./replies.ts";

/** The lines a page shows for one request: the system prompt, tools and messages. */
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
  console.log = () => {}; // the example prints its answers; this script prints only the requests
  try {
    const { requests } = await withReplay({ exchanges: CONVERSATION }, example);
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
