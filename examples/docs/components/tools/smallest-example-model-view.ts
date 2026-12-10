// The script behind the Tools page's "What the model sees" block. It runs smallest-example.ts under
// wire replay and prints the tools and the conversation from each request body the OpenAI provider
// sent: exactly what the vendor receives. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/components/tools/smallest-example-model-view.ts
import { withReplay, type RecordedRequest } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";
import { RECORDED } from "./smallest-example-output.ts";

type Item = Record<string, unknown>;

/** The lines a page shows for one Responses API request body. */
export function describeRequest(request: RecordedRequest): string[] {
  const body = request.body;
  const lines = [`instructions: ${String(body.instructions)}`];
  for (const tool of (body.tools ?? []) as Item[]) {
    lines.push(`tool ${String(tool.name)}: ${String(tool.description)}`);
    lines.push(`  parameters: ${JSON.stringify(tool.parameters)}`);
  }
  for (const item of (body.input ?? []) as Item[]) {
    if (item.type === "function_call") {
      lines.push(`function_call ${String(item.call_id)}: ${String(item.name)} ${String(item.arguments)}`);
    } else if (item.type === "function_call_output") {
      lines.push(`function_call_output ${String(item.call_id)}: ${String(item.output)}`);
    } else {
      lines.push(`${String(item.role)}: ${String(item.content)}`);
    }
  }
  return lines;
}

export async function main(): Promise<string[]> {
  const print = console.log;
  console.log = () => {}; // the example prints its answer; this script prints only the requests
  try {
    const { requests } = await withReplay({ exchanges: RECORDED }, example);
    return requests.flatMap((request, index) => [
      ...(index > 0 ? [""] : []),
      `request ${index + 1}: POST ${new URL(request.url).pathname}`,
      ...describeRequest(request)
    ]);
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
