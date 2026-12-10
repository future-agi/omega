// The script behind the page's "What the model sees" block: runs seats.ts against the recorded
// replies and prints each request. Record ids and the context version id change on every run, so
// they are printed as <id> and <version>.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay, type ModelRequestView } from "@omega/core/testing";
import { SEATS } from "./replies.ts";
import { main as example } from "./seats.ts";

const stable = (text: string) =>
  text
    .replace(/ctxv_[0-9a-f]+/g, "<version>")
    .replace(/mem:mem_[0-9a-f-]+/g, "mem:<id>")
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>")
    .replace(/Current date \(UTC\): \d{4}-\d{2}-\d{2}\./g, "Current date (UTC): <date>.");

export function describeView(view: ModelRequestView): string[] {
  return [
    `system: ${stable(view.system)}`,
    `tools: ${view.tools.join(", ")}`,
    ...view.messages.map((message) => `${message.role}: ${message.text}`),
    ...view.toolResults.map((result) => `tool result ${result.callId}: ${result.output}`)
  ];
}

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {};
  try {
    const { requests } = await withReplay({ exchanges: SEATS }, example);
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
