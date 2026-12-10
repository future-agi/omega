// LangGraph time travel: read a thread's checkpoint history, pick the checkpoint before a node, and
// run from it again with a change. Here the checkpoints come back on the run; resuming one starts a
// new run, and the steps before it are not run again.
import { AgentWorkflowRunner, createOmega, createProviderFromModel } from "@omega/core";
import { jokeGraph } from "./joke-graph.ts";

export async function main() {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const original = await app.runWorkflow(jokeGraph, { subject: "ice cream", style: "pun" });

  const history = original.checkpoints; // (1)
  const beforeJoke = history.find((checkpoint) => checkpoint.nextNodeIds.includes("joke"))!; // (2)
  const runner = new AgentWorkflowRunner({ runtime: app.runtime });
  const fork = await runner.resume(jokeGraph.workflow, {
    input: { subject: "ice cream", style: "limerick" } // (3)
  }, { checkpoint: beforeJoke });

  console.log(`original: ${original.output}`);
  console.log(`fork: ${fork.output}`);
  return { original, fork };
}

if (process.argv[1] === import.meta.filename) await main();
