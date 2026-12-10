// A Mastra workflow (createStep, createWorkflow().then(step).commit(), createRun().start()), ported.
// A step that runs your code is a tool step; the tool's input schema is the step's input schema.
import { createOmega, defineWorkflow, inputStep, outputStep, tool, toolStep } from "@omega/core";

const formatMessage = tool({
  name: "format_message", // (1)
  description: "Upper-case a message.",
  inputSchema: { message: "string" },
  execute: ({ message }: { message: string }) => ({ formatted: message.toUpperCase() })
});

export const testWorkflow = defineWorkflow({
  id: "test-workflow",
  name: "Test workflow",
  steps: [ // (2)
    inputStep(),
    toolStep("step-1", formatMessage, { arguments: { message: "{{input.message}}" } }),
    outputStep("final", { input: { output: "{{nodes.step-1.content.formatted}}" } }) // (3)
  ]
});

export async function main() {
  const app = createOmega();
  const run = await app.runWorkflow(testWorkflow, { message: "hello" }); // (4)
  console.log(`${run.status}: ${JSON.stringify(run.output)}`);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
