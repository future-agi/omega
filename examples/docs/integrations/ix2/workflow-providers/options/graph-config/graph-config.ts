// OmegaGraphWorkflowRuntimeProviderConfig: agents referenced by id, the runtime each run uses, a
// superstep cap, and the event hook.
import {
  OmegaRuntime,
  dispatchOmegaRuntimeAdapterBridge,
  type AgentWorkflow,
  type AgentWorkflowStreamEvent
} from "@omega/core";
import { startOmegaGraphWorkflowRuntimeProvider } from "@omega/workflow-graph-provider";

const review: AgentWorkflow = {
  id: "draft-and-review",
  name: "Draft and review",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "draft", kind: "agent", config: { agentId: "writer" } }, // (1)
    {
      id: "review",
      kind: "agent",
      config: { agentId: "editor", inputFrom: "nodes.draft.content" }
    },
    { id: "final", kind: "output", config: { inputFrom: "nodes.review.content" } }
  ],
  edges: [
    { id: "a", source: "input", target: "draft" },
    { id: "b", source: "draft", target: "review" },
    { id: "c", source: "review", target: "final" }
  ]
};

export async function main(maxSupersteps?: number) {
  const events: AgentWorkflowStreamEvent[] = [];
  const provider = await startOmegaGraphWorkflowRuntimeProvider({
    workflow: review,
    agents: [
      { id: "writer", name: "Writer", instructions: "Draft it.", model: "echo" },
      { id: "editor", name: "Editor", instructions: "Tighten it.", model: "echo" }
    ],
    runtimeFactory: () => new OmegaRuntime(), // (2)
    ...(maxSupersteps !== undefined ? { maxSupersteps } : {}), // (3)
    onEvent: (event) => { // (4)
      events.push(event);
    },
    metadata: { owner: "docs-team" }
  });
  try {
    const { invocation } = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, {
      operation: "workflow_run",
      objective: "Draft a changelog line",
      input: "faster sync"
    }, { headers: provider.headers });
    console.log(`${invocation.status}: ${invocation.output}`);
    console.log(`events: ${events.length}, from ${events[0]?.kind} to ${events.at(-1)?.kind}`);
    const { nodeCount, owner } = provider.manifest.metadata ?? {};
    console.log(`manifest metadata: nodes ${nodeCount}, owner ${owner}`);
    return { invocation, events, provider };
  } finally {
    await provider.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
