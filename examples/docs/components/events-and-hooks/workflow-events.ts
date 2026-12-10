// A workflow reports its progress through onEvent. The runner waits for the handler on every event,
// and a handler that throws makes the run return "failed".
import {
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep
} from "@omega/core";

export async function main(failOn?: string) {
  const model = "openai:gpt-4o-mini";
  const writer = { id: "writer", name: "Writer", instructions: "Reply in one sentence.", model };
  const flow = defineWorkflow({
    name: "Reply to a ticket",
    steps: [inputStep(), agentStep("reply", writer), outputStep()] // (1)
  });
  const app = createOmega({ providers: [createProviderFromModel(model)] });

  const quiet = new Set([
    "workflow.model.stream",
    "workflow.superstep.started",
    "workflow.checkpointed"
  ]);
  const seen: string[] = [];
  const run = await app.runWorkflow(flow, "My parcel is late.", {
    onEvent: (event) => {
      if (quiet.has(event.kind)) return; // (2)
      seen.push(event.nodeId !== undefined ? `${event.kind} ${event.nodeId}` : event.kind);
      if (event.kind === failOn) throw new Error(`handler refused ${event.kind}`); // (3)
    }
  });
  for (const line of seen) console.log(line);
  console.log(`status: ${run.status}`);
  return { run, seen };
}

if (process.argv[1] === import.meta.filename) await main();
