// OmegaToolWorkflowStepOptions: `arguments` are the tool's arguments, rendered as templates.
// Without them, an object input becomes the arguments, and any other input becomes { input }.
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@omega/core";
import type { JsonObject } from "@omega/core";

export async function main() {
  const seen: JsonObject[] = [];
  const record = tool({
    name: "record_args",
    description: "Record what the tool was called with.",
    inputSchema: {
      type: "object",
      properties: {
        sku: { type: "string" },
        quantity: { type: "number" },
        input: { type: "string" }
      }
    },
    execute: (args: JsonObject) => {
      seen.push(args);
      return args;
    }
  });

  const flow = (options: { arguments?: Record<string, string> }) =>
    defineWorkflow({
      name: "Args",
      steps: [inputStep(), toolStep("call", record, options), outputStep()]
    });

  const app = createOmega();
  await app.runWorkflow(flow({ arguments: { sku: "{{input.item}}" } }), { item: "MUG-01" }); // (1)
  await app.runWorkflow(flow({}), { sku: "MUG-01", quantity: 2 }); // (2)
  await app.runWorkflow(flow({}), "MUG-01"); // (3)
  return seen;
}

if (process.argv[1] === import.meta.filename) await main();
