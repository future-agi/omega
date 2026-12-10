import {
  InMemoryWorkflowRunStore,
  OmegaRuntime,
  ProviderRegistry,
  type AgentSpec,
  type AgentWorkflow,
  type WorkflowRunStore
} from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import type { StudioWorkflowFixture } from "./server.js";

export interface DeterministicStudioFixture {
  readonly fixture: StudioWorkflowFixture;
  readonly store: WorkflowRunStore;
  readonly model: ReturnType<typeof scriptedModel>;
}

/** A keyless fixture used by contract tests and examples; it runs the real workflow runner. */
export function createDeterministicStudioFixture(): DeterministicStudioFixture {
  const model = scriptedModel({ id: "studio-scripted", stream: true, turns: ["Studio says hello."] });
  const agent: AgentSpec = {
    id: "studio-agent",
    name: "Studio fixture agent",
    instructions: "Return the scripted answer exactly.",
    model: model.id,
    tools: []
  };
  const workflow: AgentWorkflow = {
    id: "studio-fixture-workflow",
    name: "Studio fixture workflow",
    version: "1",
    description: "Deterministic local Studio contract fixture.",
    entryNodeIds: ["input"],
    outputNodeId: "answer",
    nodes: [
      { id: "input", kind: "input", label: "Input" },
      { id: "answer", kind: "agent", label: "Answer", config: { agentId: agent.id } }
    ],
    edges: [{ id: "input-to-answer", source: "input", target: "answer", kind: "next" }]
  };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return {
    fixture: { workflow, runnerOptions: { runtime, agents: [agent] } },
    store: new InMemoryWorkflowRunStore(),
    model
  };
}
