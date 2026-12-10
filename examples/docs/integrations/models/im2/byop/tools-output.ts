// The output block under "Tool calls" on integrations/models/bring-your-own-provider: runs tools.ts
// against the in-process stand-in for the service's /chat endpoint (no network) and describes each
// request the adapter sent, the tool the runtime ran, and the answer.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { installToolStandIn, SERVICE } from "./stand-in.ts";
import { main as example } from "./tools.ts";

export async function main() {
  const service = installToolStandIn();
  const print = console.log;
  console.log = () => {};
  try {
    const result = await example(SERVICE);
    const lines: string[] = [];
    service.requests.forEach((request, index) => {
      const functions = request.functions.map((f) => f.fn).join(", ");
      lines.push(`request ${index + 1}: functions [${functions}], function_mode ${request.function_mode}`);
      for (const turn of request.turns.filter((t) => t.speaker === "model" || t.speaker === "function")) {
        if (turn.speaker === "model") {
          for (const call of turn.calls ?? []) lines.push(`  model turn: ${call.fn} ${call.call_id}, state ${call.state}`);
        } else {
          lines.push(`  function turn: ${turn.call_id} ${turn.text}`);
        }
      }
      if (index === 0) {
        for (const toolResult of result.toolResults) lines.push(`the runtime ran ${toolResult.name} for ${toolResult.id}`);
      }
    });
    lines.push(`answer: ${result.content}`);
    return lines;
  } finally {
    console.log = print;
    service.restore();
  }
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
