// Merge of MA14 (child persistence: "per-invocation" | "per-thread" | "stateless") with workflow forks and isolated child
// sessions (childSession: "isolated"), and of the reserved child-session namespace with remote A2A agents.
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  InMemoryMemoryStore,
  OmegaRuntime,
  ProviderRegistry,
  createOmega,
  remoteA2aAgent,
  validateAgentWorkflow,
  type AgentSpec,
  type AgentWorkflow,
  type JsonObject,
  type JsonValue
} from "./index.js";

const assistant: AgentSpec = {
  id: "assistant",
  name: "Assistant",
  instructions: "Reply briefly.",
  model: "echo",
  memory: { enabled: true, scopes: ["session"], writeUserMessages: true }
} as AgentSpec;

const leaf: AgentWorkflow = {
  id: "leaf",
  name: "Leaf",
  entryNodeIds: ["in"],
  outputNodeId: "out",
  nodes: [
    { id: "in", kind: "input" },
    { id: "reply", kind: "agent", config: { agentId: "assistant" } },
    { id: "out", kind: "output" }
  ],
  edges: [
    { id: "in-reply", source: "in", target: "reply" },
    { id: "reply-out", source: "reply", target: "out" }
  ]
};

function parentOf(child: AgentWorkflow, config: JsonObject, id = "parent"): AgentWorkflow {
  return {
    id,
    name: id,
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "step", kind: "workflow", config: { workflow: child as unknown as JsonObject, inputFrom: "input.text", ...config } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.step" } }
    ],
    edges: [
      { id: "input-step", source: "input", target: "step" },
      { id: "step-final", source: "step", target: "final" }
    ]
  };
}

const errors = (workflow: AgentWorkflow) => validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error");

describe("child persistence with isolated child sessions", () => {
  it("MW-1: validation refuses childSession \"isolated\" with persistence \"per-thread\" on one step", () => {
    expect(errors(parentOf(leaf, { childSession: "isolated", persistence: "per-thread" }))).toContainEqual(expect.objectContaining({
      code: "child_session_per_thread_conflict", nodeId: "step", path: "$.nodes[1].config.persistence"
    }));
    // each option alone, and isolated with stateless or per-invocation, stays valid
    expect(errors(parentOf(leaf, { childSession: "isolated" }))).toEqual([]);
    expect(errors(parentOf(leaf, { persistence: "per-thread" }))).toEqual([]);
    expect(errors(parentOf(leaf, { childSession: "isolated", persistence: "stateless" }))).toEqual([]);
    expect(errors(parentOf(leaf, { childSession: "isolated", persistence: "per-invocation" }))).toEqual([]);
  });

  it("MW-2: validation refuses a per-thread step anywhere beneath an isolated step", () => {
    const middle = parentOf(leaf, { persistence: "per-thread" }, "middle");
    expect(errors(parentOf(middle, { childSession: "isolated" }))).toContainEqual(expect.objectContaining({
      code: "child_session_per_thread_conflict", nodeId: "step"
    }));
    const deeper = parentOf(parentOf(middle, {}, "between"), { childSession: "isolated" });
    expect(errors(deeper)).toContainEqual(expect.objectContaining({ code: "child_session_per_thread_conflict" }));
    // a per-thread step beneath a shared (default) step is fine
    expect(errors(parentOf(middle, {}))).toEqual([]);
  });

  it("MW-3: a stateless child's record keeps neither a resume checkpoint nor a fork history", async () => {
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), memory: new InMemoryMemoryStore() });
    const runner = new AgentWorkflowRunner({ runtime, agents: [assistant] });
    const control = await runner.run(parentOf(leaf, {}), { input: { text: "hi" }, sessionId: "s-1" });
    const kept = control.steps.find((step) => step.nodeId === "step")!.childRuns![0]!;
    expect(Array.isArray(kept.checkpoints)).toBe(true);

    for (const config of [{ persistence: "stateless" }, { persistence: "stateless", childSession: "isolated" }] as JsonObject[]) {
      const run = await runner.run(parentOf(leaf, config), { input: { text: "hi" }, sessionId: "s-1" });
      expect(run.status).toBe("succeeded");
      const record = run.steps.find((step) => step.nodeId === "step")!.childRuns![0]! as unknown as Record<string, unknown>;
      expect(Object.hasOwn(record, "checkpoint")).toBe(false);
      expect(Object.hasOwn(record, "checkpoints")).toBe(false);
    }
  });
});

describe("reserved child-session ids and remote A2A agents", () => {
  function stubClient() {
    const calls: JsonObject[] = [];
    return {
      calls,
      async requestV1(_method: "SendMessage" | "GetTask", params: JsonObject): Promise<JsonValue> {
        calls.push(params);
        return { task: { id: "task-1", contextId: "ctx-1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ artifactId: "a", parts: [{ text: "remote answer" }] }] } };
      }
    };
  }

  it("MW-4: a caller's reserved session id is refused for a remote agent too, before the peer is called", async () => {
    const client = stubClient();
    const app = createOmega({ providers: [new EchoModelProvider()], agents: [remoteA2aAgent({ id: "remote", name: "Remote", client })] });
    await expect(app.run("remote", "hello", { sessionId: "workflow_child_session_forged" }))
      .rejects.toMatchObject({ name: "ReservedSessionIdError", code: "reserved_session_id" });
    expect(client.calls).toHaveLength(0);
    const ok = await app.run("remote", "hello", { sessionId: "conv-1" });
    expect(ok.content).toBe("remote answer");
  });
});
