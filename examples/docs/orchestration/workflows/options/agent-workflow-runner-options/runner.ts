// AgentWorkflowRunnerOptions: a runner runs a graph on a `runtime` (its models and tools) with the
// `agents` its steps may name. A step that names no agent uses the only agent, when there is one.
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  createProviderFromModel,
  parseAgentWorkflow,
  type AgentSpec
} from "@omega/core";

export async function main() {
  const graph = parseAgentWorkflow({
    id: "answer",
    name: "Answer",
    nodes: [
      { id: "input", kind: "input" },
      { id: "answer", kind: "agent" }, // (1)
      { id: "final", kind: "output", config: { inputFrom: "nodes.answer.content" } }
    ],
    edges: [
      { id: "input-answer", source: "input", target: "answer" },
      { id: "answer-final", source: "answer", target: "final" }
    ]
  });
  const spec = (id: string): AgentSpec => ({
    id,
    name: id,
    instructions: "Answer in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: []
  });

  const runtime = new OmegaRuntime({ // (2)
    providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini"))
  });
  const one = new AgentWorkflowRunner({ runtime, agents: [spec("helper")] });
  const two = new AgentWorkflowRunner({ runtime, agents: [spec("helper"), spec("expert")] });
  return {
    single: await one.run(graph, { input: "What is a superstep?" }),
    ambiguous: await two.run(graph, { input: "What is a superstep?" })
  };
}

if (process.argv[1] === import.meta.filename) await main();
