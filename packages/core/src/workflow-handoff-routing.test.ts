import { describe, expect, it, vi } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { scriptedModel, type ScriptedTurnFunction } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, HandoffRequest, JsonObject, RunOutput } from "./types.js";
import {
  AgentWorkflowRunner, validateAgentWorkflow,
  type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowStreamEvent
} from "./workflow.js";

const transfer: HandoffRequest = { toAgentId: "b", reason: "Billing question", payload: { invoice: 42 } };
const undeclared = "Workflow handoff target must name a declared agent successor.";
const ambiguous = "Workflow handoff target matches multiple declared agent successors.";

/** Real agent runs, backed only by deterministic scripted turns. The reserved transfer tool carries
 * a target and reason; provider-native HandoffRequest responses additionally support a payload. */
function fixture(handoff: HandoffRequest | null = transfer, route = true, useTransferTool = false) {
  const respond: ScriptedTurnFunction = (request) => request.agent.id === "a" && handoff !== null
    ? {
        content: "Passing on.",
        ...(useTransferTool ? { toolCalls: [{
          id: "transfer-a", name: "omega_handoff",
          arguments: { agent: handoff.toAgentId, reason: handoff.reason }
        }] } : { handoff })
      }
    : { content: `${request.agent.id} answered` };
  const model = scriptedModel({ turns: [respond, respond, respond] });
  // Raw AgentSpec fixtures require a memory policy object; the builder's memory: false shorthand is invalid inline.
  const agents: AgentSpec[] = ["a", "b", "c", "outside"].map((id) => ({
    id, name: id, instructions: "Answer the request.", model: model.id, tools: [], memory: { enabled: false },
    ...(id === "a" ? { handoffs: ["b", "c", "outside"] } : {})
  }));
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), trace });
  const events: AgentWorkflowStreamEvent[] = [];
  const workflow: AgentWorkflow = {
    id: "workflow-handoff", name: "Workflow handoff", entryNodeIds: ["A"],
    nodes: [
      { id: "A", kind: "agent", config: { agentId: "a", retry: { maxAttempts: 3 } }, ...(route ? { handoffs: "route" as const } : {}) },
      { id: "B", kind: "agent", config: { agentId: "b" } },
      { id: "C", kind: "agent", config: { agentId: "c" } },
      // Registered and in the graph, but never a successor of A.
      { id: "elsewhere", kind: "agent", config: { agentId: "outside" } }
    ],
    edges: [{ id: "A-B", source: "A", target: "B" }, { id: "A-C", source: "A", target: "C" }]
  };
  const runner = new AgentWorkflowRunner({ runtime, agents, onEvent: (event) => { events.push(event); } });
  return { model, agents, trace, runtime, events, workflow, runner };
}

function fixedOutput(agentId: string, handoff?: HandoffRequest): RunOutput {
  return {
    id: `run-${agentId}`, agentId, sessionId: "fixture-session", traceId: `trace-${agentId}`,
    content: `${agentId} answered`, messages: [], toolResults: [], learningItems: [], memoriesWritten: [],
    ...(handoff === undefined ? {} : { handoff })
  };
}

function roundTrip(checkpoint: AgentWorkflowCheckpoint): AgentWorkflowCheckpoint {
  return JSON.parse(JSON.stringify(checkpoint)) as AgentWorkflowCheckpoint;
}

describe("workflow agent handoff routing (deterministic, no provider network)", () => {
  it("routes a handoff only to the matching successor with its reason and payload", async () => {
    const { runner, workflow, model, trace, events } = fixture();
    const run = await runner.run(workflow, { input: "Invoice request" });

    expect(run.status).toBe("succeeded");
    expect(model.requests.map((request) => request.agent.id)).toEqual(["a", "b"]);
    expect(run.steps.map((step) => step.nodeId)).toEqual(["A", "B"]);
    expect(run.steps[1]?.input).toEqual(transfer);
    expect(model.requests[1]?.messages.find((message) => message.role === "user")?.content).toBe(JSON.stringify(transfer));
    expect(run.steps[0]?.output).toMatchObject({ omegaCommand: {
      goto: "B", update: { agentId: "a", handoff: transfer }, payload: { B: transfer }
    } });
    expect(run.checkpoints[0]?.matchedEdgeIds).toEqual(["A-B"]);
    expect(run.checkpoints[0]?.state.commandPayloads).toEqual({ A: { B: transfer } });
    expect(events.find((event) => event.kind === "workflow.step.finished" && event.nodeId === "A")?.step?.output)
      .toEqual(run.steps[0]?.output);
    const messages = trace.events.filter((event) => event.kind === "agent.message.sent");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.data).toMatchObject({ message: {
      content: run.steps[0]?.output, metadata: { edgeId: "A-B", sourceNodeId: "A", targetNodeId: "B" }
    } });
  });

  it("routes the reserved transfer tool to B without executing C", async () => {
    const handoff = { toAgentId: "b", reason: "Billing question" };
    const { runner, workflow, model } = fixture(handoff, true, true);
    const run = await runner.run(workflow, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(model.requests.map((request) => request.agent.id)).toEqual(["a", "b"]);
    expect(run.steps[1]?.input).toEqual(handoff);
    expect(run.steps[0]?.output).toMatchObject({ omegaCommand: {
      goto: "B", update: { toolResults: [{ name: "omega_handoff", ok: true }] }, payload: { B: handoff }
    } });
  });

  it("uses command routing even when the selected edge condition is false and the other edge is fallback", async () => {
    const { runner, workflow, model } = fixture();
    const run = await runner.run({
      ...workflow,
      edges: [
        { ...workflow.edges[0]!, condition: { path: "output.never", equals: true } },
        { ...workflow.edges[1]!, kind: "fallback" }
      ]
    }, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(model.requests.map((request) => request.agent.id)).toEqual(["a", "b"]);
    expect(run.checkpoints[0]?.matchedEdgeIds).toEqual(["A-B"]);
  });

  it("exposes the handoff in node state for explicit successor input mappings", async () => {
    const { runner, workflow, model } = fixture();
    const run = await runner.run({
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "B"
        ? { ...node, config: { ...node.config, inputFrom: "nodes.A.handoff.payload" } } : node)
    }, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(run.steps[1]?.input).toEqual({ invoice: 42 });
    expect(model.requests[1]?.messages.find((message) => message.role === "user")?.content).toBe('{"invoice":42}');
  });

  it("fails an undeclared handoff with a typed step failure and never retries or runs a successor", async () => {
    const { runner, workflow, model, events, trace } = fixture({ ...transfer, toAgentId: "outside" });
    const run = await runner.run(workflow, { input: "x" });

    expect(run.status).toBe("failed");
    expect(run.output).toEqual({ error: undeclared });
    expect(model.requests.map((request) => request.agent.id)).toEqual(["a"]);
    expect(run.steps).toHaveLength(1);
    expect(run.steps[0]).toMatchObject({ status: "failed", attempts: 1, error: undeclared,
      metadata: { failure: "handoff_target_not_successor" } });
    expect(events.some((event) => event.kind === "workflow.step.retrying")).toBe(false);
    expect(trace.events.find((event) => event.kind === "workflow.step.failed")?.data)
      .toMatchObject({ metadata: { failure: "handoff_target_not_successor" } });
    expect(run.checkpoints.at(-1)?.matchedEdgeIds).toEqual([]);
  });

  it("fails an ambiguous handoff when two declared successor nodes use the target agent", async () => {
    const { runner, workflow, model } = fixture();
    const run = await runner.run({
      ...workflow,
      nodes: workflow.nodes.map((node) => node.id === "C" ? { ...node, config: { agentId: "b" } } : node)
    }, { input: "x" });

    expect(run.status).toBe("failed");
    expect(run.output).toEqual({ error: ambiguous });
    expect(model.requests.map((request) => request.agent.id)).toEqual(["a"]);
    expect(run.steps[0]).toMatchObject({ status: "failed", attempts: 1,
      metadata: { failure: "handoff_target_ambiguous" } });
    expect(run.checkpoints.at(-1)?.matchedEdgeIds).toEqual([]);
  });

  it("does not count a non-agent successor with a matching agentId as a handoff destination", async () => {
    const { runner, workflow, model } = fixture();
    const run = await runner.run({
      ...workflow, nodes: workflow.nodes.map((node) => node.id === "B" ? { ...node, kind: "output" as const } : node)
    }, { input: "x" });

    expect(run.status).toBe("failed");
    expect(run.steps[0]?.error).toBe(undeclared);
    expect(model.requests.map((request) => request.agent.id)).toEqual(["a"]);
  });

  it("treats parallel edges to one successor as one destination and delivers its payload once", async () => {
    const { runner, workflow, model } = fixture();
    const run = await runner.run({
      ...workflow, edges: [...workflow.edges, { id: "also-A-B", source: "A", target: "B" }]
    }, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(model.requests.map((request) => request.agent.id)).toEqual(["a", "b"]);
    expect(run.steps[1]?.input).toEqual(transfer);
    expect(run.checkpoints[0]?.matchedEdgeIds).toEqual(["A-B", "also-A-B"]);
  });

  it("matches an inline successor agent rather than a shadowed config.agentId", async () => {
    const { runner, workflow, model } = fixture();
    const run = await runner.run({
      ...workflow, nodes: workflow.nodes.map((node) => node.id === "B"
        ? { ...node, config: { agent: { id: "b", name: "Inline B", instructions: "Answer.", model: model.id, tools: [], memory: { enabled: false } }, agentId: "c" } } : node)
    }, { input: "x" });

    expect(run.status, JSON.stringify({ output: run.output, steps: run.steps })).toBe("succeeded");
    expect(model.requests.map((request) => request.agent.id)).toEqual(["a", "b"]);
    expect(run.steps[1]?.input).toEqual(transfer);
  });

  it.each(["shadowed inline", "sole registered default"] as const)(
    "requires approval for a %s successor, rejects denial, and executes only after approval",
    async (resolution) => {
      const { runtime, workflow, agents, model, trace } = fixture();
      const source: AgentSpec = { ...agents[0]!, handoffPolicies: [{ toAgentId: "b", requireApproval: true }] };
      const flow: AgentWorkflow = {
        ...workflow,
        nodes: [
          { id: "A", kind: "agent", handoffs: "route", config: { agent: source as unknown as JsonObject, agentId: "outside" } },
          { id: "B", kind: "agent", config: resolution === "shadowed inline"
            ? { agent: agents[1]! as unknown as JsonObject, agentId: "c" } : {} }
        ],
        edges: [{ id: "A-B", source: "A", target: "B", condition: { path: "output.never", equals: true } }]
      };
      const runner = new AgentWorkflowRunner({ runtime, agents: resolution === "shadowed inline" ? agents : [agents[1]!] });
      const parked = await runner.run(flow, { input: "x" });
      expect(parked.status, JSON.stringify({ output: parked.output, steps: parked.steps })).toBe("waiting");
      expect(model.requests.map((request) => request.agent.id)).toEqual(["a"]);
      expect(parked.steps[1]).toMatchObject({ nodeId: "B", status: "waiting", waiting: {
        kind: "approval", approvalId: "handoff:A-B",
        reason: "Handoff from a to b requires approval (handoffPolicies requireApproval)."
      } });
      expect(trace.events.find((event) => event.kind === "agent.message.sent")?.data).toMatchObject({ message: {
        from: { agentId: "a" }, to: { agentId: "b" }, metadata: { handoffPolicy: { toAgentId: "b", requireApproval: true } }
      } });
      expect(trace.events.find((event) => event.kind === "agent.task.delegated")?.data)
        .toMatchObject({ task: { from: { agentId: "a" }, to: { agentId: "b" }, approvalRequirements: ["handoff_route_approval"] } });
      expect(trace.events.find((event) => event.kind === "agent.context_lease.created")?.data)
        .toMatchObject({ contextLease: { issuer: { agentId: "a" }, holder: { agentId: "b" } } });
      expect(trace.events.find((event) => event.kind === "workflow.step.waiting" && event.data.nodeId === "B")?.data)
        .toMatchObject({ agentId: "b" });
      const checkpoint = roundTrip(parked.checkpoints.at(-1)!);
      const rejected = await runner.resume(flow, {
        input: "x", metadata: { workflowApprovals: { "handoff:A-B": { approved: false, reason: "Denied" } } }
      }, { checkpoint });
      expect(rejected.status).toBe("failed");
      expect(rejected.steps.at(-1)?.error).toBe("Handoff handoff:A-B was rejected: Denied");
      expect(model.requests.map((request) => request.agent.id)).toEqual(["a"]);
      const approved = await runner.resume(flow, {
        input: "x", metadata: { workflowApprovals: { "handoff:A-B": true } }
      }, { checkpoint: roundTrip(checkpoint) });
      expect(approved.status).toBe("succeeded");
      expect(model.requests.map((request) => request.agent.id)).toEqual(["a", "b"]);
      expect(approved.steps.at(-1)).toMatchObject({ nodeId: "B", status: "succeeded", input: transfer });
      expect(trace.events.find((event) => event.kind === "workflow.step.finished" && event.data.nodeId === "B")?.data)
        .toMatchObject({ agentId: "b" });
    }
  );

  it.each(["workflow", "map"] as const)(
    "does not retry a %s parent after a child handoff routing failure",
    async (kind) => {
      const { runner, workflow, runtime, trace, events } = fixture();
      let sourceCalls = 0;
      const calls = vi.spyOn(runtime, "run").mockImplementation(async (agent) => fixedOutput(agent.id,
        agent.id === "a" ? (++sourceCalls === 1 ? { ...transfer, toAgentId: "outside" } : transfer) : undefined));
      const parent: AgentWorkflow = {
        id: `parent-${kind}`, name: "Retrying parent", nodes: [{ id: "nested", kind,
          config: { workflow: workflow as unknown as JsonObject, retry: { maxAttempts: 2 } } }], edges: []
      };
      const run = await runner.run(parent, { input: kind === "map" ? ["x"] : "x" });
      expect(run.status).toBe("failed");
      expect(sourceCalls).toBe(1);
      expect(calls.mock.calls.map(([agent]) => agent.id)).toEqual(["a"]);
      expect(run.steps).toHaveLength(1);
      expect(run.steps[0]).toMatchObject({ nodeId: "nested", status: "failed", attempts: 1, error: undeclared,
        metadata: { failure: "handoff_target_not_successor" } });
      expect(run.steps[0]?.childRuns?.[0]?.checkpoint?.state.steps).toEqual(expect.arrayContaining([
        expect.objectContaining({ nodeId: "A", status: "failed", metadata: { failure: "handoff_target_not_successor" } })
      ]));
      expect(events.some((event) => event.kind === "workflow.step.retrying")).toBe(false);
      expect(trace.events.some((event) => event.kind === "workflow.step.retrying")).toBe(false);
    }
  );

  it("preserves a typed handoff failure through both map and workflow retry boundaries", async () => {
    const { runner, workflow, runtime, trace } = fixture();
    let sourceCalls = 0;
    vi.spyOn(runtime, "run").mockImplementation(async (agent) => fixedOutput(agent.id,
      agent.id === "a" ? (++sourceCalls === 1 ? { ...transfer, toAgentId: "outside" } : transfer) : undefined));
    const middle: AgentWorkflow = {
      id: "middle", name: "Middle", nodes: [{ id: "items", kind: "map",
        config: { workflow: workflow as unknown as JsonObject, retry: { maxAttempts: 2 } } }], edges: []
    };
    const outer: AgentWorkflow = {
      id: "outer", name: "Outer", nodes: [{ id: "nested", kind: "workflow",
        config: { workflow: middle as unknown as JsonObject, retry: { maxAttempts: 2 } } }], edges: []
    };
    const run = await runner.run(outer, { input: ["x"] });
    expect(run.status).toBe("failed");
    expect(sourceCalls).toBe(1);
    expect(run.steps[0]).toMatchObject({ status: "failed", attempts: 1, error: undeclared,
      metadata: { failure: "handoff_target_not_successor" } });
    expect(trace.events.some((event) => event.kind === "workflow.step.retrying")).toBe(false);
  });

  it("does not match an unpadded handoff to a padded inline agent id", async () => {
    const { runner, workflow, model } = fixture();
    const run = await runner.run({
      ...workflow, nodes: workflow.nodes.map((node) => node.id === "B" ? { ...node, config: {
        agent: { id: " b ", name: "Padded B", instructions: "Answer.", model: model.id, tools: [], memory: { enabled: false } }
      } } : node)
    }, { input: "x" });
    expect(run.status).toBe("failed");
    expect(run.steps[0]).toMatchObject({ status: "failed", attempts: 1, error: undeclared,
      metadata: { failure: "handoff_target_not_successor" } });
    expect(model.requests.map((request) => request.agent.id)).toEqual(["a"]);
  });

  it.each([
    { target: " b ", registeredSuccessor: false, selected: "B" },
    { target: " b ", registeredSuccessor: true, selected: "B" },
    { target: "b", registeredSuccessor: true, selected: "C" }
  ])("matches exact inline ids without false ambiguity: $target, registered successor $registeredSuccessor", async ({ target, registeredSuccessor, selected }) => {
    const { runner, workflow, model, trace } = fixture({ ...transfer, toAgentId: target });
    const run = await runner.run({
      ...workflow, nodes: workflow.nodes.map((node) => node.id === "B" ? { ...node, config: {
        agent: { id: " b ", name: "Padded B", instructions: "Answer.", model: model.id, tools: [], memory: { enabled: false } }
      } } : node.id === "C" && registeredSuccessor ? { ...node, config: { agentId: " b " } } : node)
    }, { input: "x" });
    expect(run.status, JSON.stringify({ output: run.output, steps: run.steps })).toBe("succeeded");
    expect(model.requests.map((request) => request.agent.id)).toEqual(["a", target]);
    expect(run.steps.map((step) => step.nodeId)).toEqual(["A", selected]);
    expect(trace.events.find((event) => event.kind === "agent.message.sent")?.data)
      .toMatchObject({ message: { to: { agentId: target } } });
    expect(trace.events.find((event) => event.kind === "workflow.step.finished" && event.data.nodeId === selected)?.data)
      .toMatchObject({ agentId: target });
  });

  it("preserves an omitted handoff payload without inventing application input", async () => {
    const handoff = { toAgentId: "b", reason: "Ask billing" };
    const { runner, workflow } = fixture(handoff);
    const run = await runner.run(workflow, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(run.steps[1]?.input).toEqual(handoff);
    expect(run.checkpoints[0]?.state.commandPayloads).toEqual({ A: { B: handoff } });
  });

  it("keeps normal outgoing edges and checkpoint shape when an opted-in agent makes no handoff", async () => {
    const { runner, workflow, model } = fixture(null);
    const run = await runner.run(workflow, { input: "x" });

    expect(run.status).toBe("succeeded");
    expect(model.requests.map((request) => request.agent.id).sort()).toEqual(["a", "b", "c"]);
    expect(run.checkpoints[0]?.matchedEdgeIds).toEqual(["A-B", "A-C"]);
    expect(run.checkpoints[0]?.state).not.toHaveProperty("commandPayloads");
    expect(run.steps[0]?.output).not.toHaveProperty("omegaCommand");
    expect(run.steps[0]?.output).not.toHaveProperty("handoff");
  });

  it("ignores handoffs without opt-in with byte-identical outputs and inputs to the legacy baseline", async () => {
    const legacy = fixture(null, false);
    const ignored = fixture(transfer, false);
    vi.spyOn(legacy.runtime, "run").mockImplementation(async (agent) => fixedOutput(agent.id));
    const calls = vi.spyOn(ignored.runtime, "run").mockImplementation(async (agent) => fixedOutput(agent.id, agent.id === "a" ? transfer : undefined));
    const baseline = await legacy.runner.run(legacy.workflow, { input: "x" });
    const actual = await ignored.runner.run(ignored.workflow, { input: "x" });

    expect(actual.status).toBe("succeeded");
    expect(calls.mock.calls.map(([agent]) => agent.id).sort()).toEqual(["a", "b", "c"]);
    expect(JSON.stringify(actual.output)).toBe(JSON.stringify(baseline.output));
    expect(JSON.stringify(actual.steps.map(({ nodeId, input, output }) => ({ nodeId, input, output }))))
      .toBe(JSON.stringify(baseline.steps.map(({ nodeId, input, output }) => ({ nodeId, input, output }))));
    expect(JSON.stringify(actual.checkpoints.at(-1)?.state.nodes)).toBe(JSON.stringify(baseline.checkpoints.at(-1)?.state.nodes));
    expect(actual.checkpoints.at(-1)?.state).not.toHaveProperty("commandPayloads");
  });

  it("rejects handoffs route on a non-agent node before execution", async () => {
    const { runner, workflow, model } = fixture();
    const invalid: AgentWorkflow = {
      ...workflow, nodes: workflow.nodes.map((node) => node.id === "A" ? { ...node, kind: "output" as const } : node)
    };
    expect(validateAgentWorkflow(invalid)).toContainEqual({
      severity: "error", path: "$.nodes[0].handoffs", nodeId: "A", message: 'handoffs: "route" is only supported on agent nodes.'
    });
    await expect(runner.run(invalid, { input: "x" })).rejects.toThrow('handoffs: "route" is only supported on agent nodes.');
    expect(model.calls).toBe(0);
  });

  it("resumes the checkpointed handoff branch and payload on a fresh runner without rerunning A", async () => {
    const first = fixture();
    const paused = await new AgentWorkflowRunner({ runtime: first.runtime, agents: first.agents, breakpoints: { after: ["A"] } })
      .run(first.workflow, { input: "x" });
    expect(paused.status).toBe("waiting");
    expect(first.model.requests.map((request) => request.agent.id)).toEqual(["a"]);
    const checkpoint = roundTrip(paused.checkpoints.at(-1)!);
    expect(checkpoint.nextNodeIds).toEqual(["B"]);
    expect(checkpoint.matchedEdgeIds).toEqual(["A-B"]);
    expect(checkpoint.state.commandPayloads).toEqual({ A: { B: transfer } });

    // A fresh runtime would choose C if A were accidentally run again.
    const fresh = fixture({ toAgentId: "c", reason: "Wrong branch", payload: { wrong: true } });
    const resumed = await fresh.runner.resume(first.workflow, { input: "x" }, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(fresh.model.requests.map((request) => request.agent.id)).toEqual(["b"]);
    expect(resumed.steps.map((step) => step.nodeId)).toEqual(["A", "B"]);
    expect(resumed.steps[0]?.output).toEqual(paused.steps[0]?.output);
    expect(resumed.steps[1]?.input).toEqual(transfer);
    expect(fresh.model.requests[0]?.messages.find((message) => message.role === "user")?.content).toBe(JSON.stringify(transfer));
  });
});
