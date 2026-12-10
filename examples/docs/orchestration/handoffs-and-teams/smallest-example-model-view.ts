// The script behind the "What the model sees" block of the Handoffs and teams page: it runs
// smallest-example.ts against the recorded replies and prints what each model request contained.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/handoffs-and-teams/smallest-example-model-view.ts
import { withReplay, type ModelRequestView } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";
import { RECORDED } from "./smallest-example-output.ts";

function describeView(view: ModelRequestView): string[] {
  return [
    `system: ${view.system}`,
    `tools: ${view.tools.length > 0 ? view.tools.join(", ") : "(none)"}`,
    ...view.messages.map((message) => `${message.role}: ${message.text}`),
    ...view.toolResults.map((result) => `tool result ${result.callId}: ${result.output}`)
  ];
}

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {};
  try {
    const { requests } = await withReplay({ exchanges: RECORDED }, example);
    return requests.flatMap((request, index) => [
      ...(index > 0 ? [""] : []),
      `request ${index + 1}`,
      ...describeView(request.view)
    ]);
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
