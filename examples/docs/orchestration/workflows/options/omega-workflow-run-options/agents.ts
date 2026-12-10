// OmegaWorkflowRunOptions: `agents` adds agents for one run. A graph that names an agent by id runs
// only when the app knows that agent; the tools of an agent() given here are registered on the app.
import {
  agent,
  createOmega,
  createProviderFromModel,
  parseAgentWorkflow,
  tool
} from "@omega/core";

export async function main() {
  const graph = parseAgentWorkflow({
    id: "triage",
    name: "Triage",
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "classify", kind: "agent", config: { agentId: "classifier" } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.classify.content" } }
    ],
    edges: [
      { id: "input-classify", source: "input", target: "classify" },
      { id: "classify-final", source: "classify", target: "final" }
    ]
  });
  const lookupAccount = tool({
    name: "lookup_account",
    description: "Look up an account.",
    inputSchema: { email: "string" },
    execute: ({ email }: { email: string }) => ({ email, plan: "pro" })
  });
  const classifier = agent({
    id: "classifier",
    name: "Classifier",
    instructions: "Classify the ticket as billing, bug or other. Answer with one word.",
    model: "openai:gpt-4o-mini",
    tools: [lookupAccount]
  });

  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const missing = await app.runWorkflow(graph, "I was charged twice.");
  const withAgent = await app.runWorkflow(graph, "I was charged twice.", {
    agents: [classifier] // (1)
  });
  const registered = app.runtime.tools.get("lookup_account") !== undefined;
  return { missing, withAgent, registered };
}

if (process.argv[1] === import.meta.filename) await main();
