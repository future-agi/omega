// Stream a workflow: onEvent receives every step, checkpoint and model event as it happens.
// agentWorkflowStreamEventToJson turns an event into plain JSON, ready for a log or a browser.
import {
  agentStep,
  agentWorkflowStreamEventToJson,
  createOmega,
  createProviderFromModel,
  defineWorkflow,
  inputStep,
  outputStep,
  type AgentWorkflowStreamEvent
} from "@omega/core";

export async function main() {
  const summarizer = {
    id: "summarizer",
    name: "Summarizer",
    instructions: "Summarize the ticket in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: []
  };
  const flow = defineWorkflow({
    name: "Summarize",
    steps: [inputStep(), agentStep("summary", summarizer), outputStep("final")]
  });

  const log: string[] = [];
  const onEvent = (event: AgentWorkflowStreamEvent) => {
    const json = agentWorkflowStreamEventToJson(event); // (1)
    const detail = (json.modelStream as { kind: string } | undefined)?.kind
      ?? (json.checkpoint as { phase: string } | undefined)?.phase;
    if (detail === "model.stream.raw") return; // (2)
    log.push([json.kind, json.nodeId ?? json.superstep ?? "", detail ?? ""].join(" ").trim());
  };
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const run = await app.runWorkflow(flow, "The export button does nothing on Safari.", { onEvent });
  console.log(log.join("\n"));
  return { run, log };
}

if (process.argv[1] === import.meta.filename) await main();
