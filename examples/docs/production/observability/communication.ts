// A two-agent workflow records how its agents communicated: a context lease, a message and a task
// for each hand-off between agent steps. The trace file is what `omega trace` reads.
import {
  FileTraceSink,
  agentStep,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep
} from "@omega/core";

export async function main(traceFile = ".omega/traces.json") {
  const model = "openai:gpt-4o-mini";
  const drafter = { id: "drafter", name: "Drafter", instructions: "Draft a reply.", model };
  const reviewer = { id: "reviewer", name: "Reviewer", instructions: "Tighten the draft.", model };
  const flow = defineWorkflow({
    name: "Reply to a ticket",
    steps: [inputStep(), agentStep("draft", drafter), agentStep("review", reviewer), outputStep()]
  });
  const app = createOmega({
    providers: [createProviderFromModel(model)],
    trace: new FileTraceSink(traceFile) // (1)
  });
  return app.runWorkflow(flow, "My parcel is late.");
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
