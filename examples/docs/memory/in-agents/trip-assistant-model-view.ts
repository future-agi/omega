// The script behind the page's "What the model sees" block: runs trip-assistant.ts against the
// recorded replies and prints what the model received on each request. Record ids and the context
// pack's version id are generated per run, so they print as <id>. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay, type ModelRequestView } from "@omega/core/testing";
import { TRIP } from "./replies.ts";
import { main as example } from "./trip-assistant.ts";

/** Replace the per-run ids, times and date with placeholders, so the block reads the same on every run. */
export function stableIds(text: string): string {
  return text
    .replace(/ctxv_[0-9a-f]+/g, "ctxv_<id>")
    .replace(/mem_[0-9a-f-]{36}/g, "mem_<id>")
    .replace(/Current date \(UTC\): \d{4}-\d{2}-\d{2}\./, "Current date (UTC): <date>.")
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>").replace(/ t=\d{4}-\d{2}-\d{2}\b/g, " t=<date>");
}

/** The lines a page shows for one request: the system prompt, tools and messages. */
export function describeView(view: ModelRequestView): string[] {
  return [
    ...stableIds(`system: ${view.system}`).split("\n"),
    `tools: ${view.tools.length > 0 ? view.tools.join(", ") : "(none)"}`,
    ...view.messages.map((message) => `${message.role}: ${message.text}`)
  ];
}

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {}; // the example prints its answers; this script prints only the requests
  try {
    const { requests } = await withReplay({ exchanges: TRIP }, example);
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
