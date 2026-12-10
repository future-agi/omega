// graph.stream(input, { streamMode: "updates" }), as a workflow: onEvent receives every event of
// the run, and a workflow.step.finished event carries the step's output.
import { createOmega, createProviderFromModel } from "@omega/core";
import { jokeGraph } from "./joke-graph.ts";

export async function main() {
  const updates: string[] = [];
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(jokeGraph, { subject: "ice cream", style: "pun" }, {
    onEvent: (event) => { // (1)
      if (event.kind === "workflow.step.finished" && event.step !== undefined) {
        const output = event.step.output as { content?: unknown };
        updates.push(`${event.nodeId}: ${JSON.stringify(output.content ?? output)}`); // (2)
      }
    }
  });
  for (const update of updates) console.log(update);
  return { run, updates };
}

if (process.argv[1] === import.meta.filename) await main();
