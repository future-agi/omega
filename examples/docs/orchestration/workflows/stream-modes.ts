// Stream a workflow by mode: streamWorkflow yields one chunk per completed step with streamMode "updates".
// A list of modes tags each chunk with its mode.
import { createOmega, defineWorkflow, inputStep, outputStep, streamWorkflow, toolStep } from "@omega/core";

export async function main() {
  const lookup = {
    name: "lookup",
    description: "Looks up a ticket title.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: true },
    execute: () => "Export button does nothing on Safari"
  };
  const flow = defineWorkflow({
    name: "Lookup",
    steps: [inputStep(), toolStep("ticket", lookup, { arguments: {} }), outputStep("final")]
  });

  const app = createOmega({ tools: [lookup] });
  const updated: string[] = [];
  for await (const chunk of streamWorkflow(app, flow, "ticket 42", { streamMode: "updates" })) { // (1)
    if ("nodeId" in chunk) updated.push(chunk.nodeId); // a paused run also ends with an __interrupt__ chunk
  }
  const modes: string[] = [];
  for await (const { mode } of streamWorkflow(app, flow, "ticket 42", { streamMode: ["updates", "tasks"] })) { // (2)
    modes.push(mode);
  }
  console.log(updated.join("\n"));
  return { updated, modes };
}

if (process.argv[1] === import.meta.filename) await main();
