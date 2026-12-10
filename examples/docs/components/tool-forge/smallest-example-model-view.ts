// The script behind the Tool forge page's "What the model sees" block. It runs smallest-example.ts
// under wire replay and prints, for each request the OpenAI provider sent, the tools it offered and
// the tool results it carried back. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/tool-forge/smallest-example-model-view.ts
import { withReplay } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";
import { RECORDED } from "./smallest-example-output.ts";

/** Print a tool result: a JSON object key by key, anything else as it is. */
function describeOutput(output: string): string[] {
  try {
    const parsed = JSON.parse(output) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.entries(parsed).map(([key, value]) => `    ${key}: ${JSON.stringify(value)}`);
    }
  } catch {
    // not JSON: print it as it is
  }
  return [`    ${output}`];
}

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {}; // the example prints its answer; this script prints only the requests
  try {
    const { requests } = await withReplay({ exchanges: RECORDED }, example);
    return requests.flatMap((request, index) => {
      const view = request.view;
      const who = view.tools.length === 0 ? "the tool writer" : "the agent";
      const lines = [`request ${index + 1} (${who}) offers: ${view.tools.join(", ") || "no tools"}`];
      const fresh = index === 0 ? view.toolResults : view.toolResults.slice(requests[index - 1]!.view.toolResults.length);
      for (const result of view.toolResults.length > 0 && who === "the agent" ? fresh : []) {
        lines.push(`  tool result ${result.callId}:`, ...describeOutput(result.output));
      }
      return lines;
    });
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
