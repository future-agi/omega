// A workflow step with `defer: true` is held, once it is ready, until a round in which no other step would start
// (LangGraph's `defer`). Deterministic fixtures: tool steps that record their order, no model and no network.
import { describe, expect, it } from "vitest";
import {
  agent, agentStep, approvalStep, createOmega, decisionStep, defineWorkflow, inputStep, outputStep, tool, toolStep, workflowEdge
} from "./framework.js";
import { OmegaRuntime } from "./runtime.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, validateAgentWorkflow, type AgentWorkflow, type AgentWorkflowNode, type AgentWorkflowRunOutput } from "./workflow.js";
import * as frontier from "./workflow-frontier.js";
import { planWorkflowFork } from "./workflow-fork.js";

function recorder() {
  const order: string[] = [];
  const rec = tool({
    name: "rec",
    description: "Record which step ran.",
    inputSchema: { id: "string" },
    execute: ({ id }: { id: string }) => { order.push(id); return { id }; }
  });
  const step = (id: string, options: { readonly defer?: boolean } = {}) => toolStep(id, rec, { arguments: { id }, ...options });
  return { order, rec, step };
}

const edges = (...pairs: readonly (readonly [string, string])[]) => pairs.map(([source, target]) => workflowEdge(source, target));
const superstepOf = (run: AgentWorkflowRunOutput, nodeId: string) => run.steps.filter((item) => item.nodeId === nodeId).map((item) => item.superstep);
const only = (run: AgentWorkflowRunOutput, nodeId: string) => {
  const found = superstepOf(run, nodeId);
  expect(found, `${nodeId} ran once`).toHaveLength(1);
  return found[0]!;
};

describe("deferred workflow steps", () => {
  it("a deferred step runs once after every other branch has finished, and without defer it runs in round two", async () => {
    const run = async (defer: boolean) => {
      const { order, step } = recorder();
      const workflow = defineWorkflow({
        id: "defer-last", name: "Defer last", outputNodeId: "final",
        steps: [inputStep("input"), step("x"), step("y"), step("y2"), step("y3"), step("final", { defer })],
        edges: edges(["input", "x"], ["x", "final"], ["input", "y"], ["y", "y2"], ["y2", "y3"])
      });
      const result = await createOmega({ trace: new InMemoryTraceSink() }).runWorkflow(workflow, "go");
      return { order, result };
    };
    const held = await run(true);
    expect(held.result.status).toBe("succeeded");
    expect(held.order.filter((id) => id === "final")).toEqual(["final"]);
    expect(only(held.result, "final")).toBeGreaterThan(only(held.result, "y3"));
    expect(held.order.at(-1)).toBe("final");
    expect(held.result.output).toMatchObject({ content: { id: "final" } });
    const plain = await run(false);
    expect(only(plain.result, "final")).toBe(2);
    expect(only(plain.result, "y2")).toBe(2);
  });

  it("a deferred step does not run while an approval beside it is pending and runs once after the resume", async () => {
    const { order, step } = recorder();
    const workflow = defineWorkflow({
      id: "defer-approval", name: "Defer approval", outputNodeId: "final",
      steps: [inputStep("input"), approvalStep("approve", { approvalId: "approve" }), step("ship"), step("final", { defer: true })],
      edges: edges(["input", "approve"], ["approve", "ship"], ["input", "final"])
    });
    const app = createOmega({ trace: new InMemoryTraceSink() });
    const waiting = await app.runWorkflow(workflow, "go");
    expect(waiting.status).toBe("waiting");
    expect(waiting.steps.some((item) => item.nodeId === "final")).toBe(false);
    expect(order).toEqual([]);
    const resumed = await app.resumeWorkflow(workflow, "go", {
      metadata: { workflowApprovals: { approve: true } },
      checkpoint: waiting.checkpoints.at(-1)!, previousSteps: waiting.steps, previousCheckpoints: waiting.checkpoints
    });
    expect(resumed.status).toBe("succeeded");
    expect(order).toEqual(["ship", "final"]);
  });

  it("a deferred step beside a loop runs after the loop's last pass", async () => {
    const { order, step } = recorder();
    const workflow = defineWorkflow({
      id: "defer-loop", name: "Defer loop", outputNodeId: "final",
      steps: [inputStep("input"), step("body"), step("check"), step("final", { defer: true })],
      edges: [
        ...edges(["input", "body"], ["body", "check"], ["input", "final"]),
        { id: "again", source: "check", target: "body", loop: { until: { path: "output.done", equals: true }, maxPasses: 3 } }
      ]
    });
    const result = await createOmega({ trace: new InMemoryTraceSink() }).runWorkflow(workflow, "go");
    expect(result.status).toBe("succeeded");
    expect(order.filter((id) => id === "body")).toHaveLength(3);
    expect(order.filter((id) => id === "final")).toEqual(["final"]);
    expect(order.at(-1)).toBe("final");
    const lastPass = Math.max(...superstepOf(result, "body"), ...superstepOf(result, "check"));
    expect(only(result, "final")).toBeGreaterThan(lastPass);
  });

  it("a Send fan-out into a deferred aggregator runs it once with every instance's output", async () => {
    const build = (defer: boolean) => {
      const { order, step } = recorder();
      const fan = tool({ returnsCommand: true,
        name: "fan", description: "Start three worker instances.", inputSchema: {},
        execute: () => ({ omegaCommand: { send: [1, 2, 3].map((n) => ({ node: "worker", input: { n } })) } })
      });
      const workflow = defineWorkflow({
        id: "defer-send", name: "Defer send", outputNodeId: "agg",
        steps: [inputStep("input"), toolStep("router", fan, { arguments: {} }), step("worker"), step("agg", { defer }), step("slow"), step("slow2"), step("slow3")],
        edges: edges(["input", "router"], ["router", "worker"], ["worker", "agg"], ["input", "slow"], ["slow", "slow2"], ["slow2", "slow3"])
      });
      return { order, workflow };
    };
    const plain = build(false);
    const app = createOmega({ trace: new InMemoryTraceSink() });
    const baseline = await app.runWorkflow(plain.workflow, "go");
    const aggPlain = baseline.steps.filter((item) => item.nodeId === "agg");
    const held = build(true);
    const result = await app.runWorkflow(held.workflow, "go");
    const agg = result.steps.filter((item) => item.nodeId === "agg");
    expect(agg.length).toBe(aggPlain.length);
    // A tool step's input carries a fresh call id per run, so compare the instances' contents.
    const shape = (item: { readonly input?: unknown }) => ((item.input as { readonly inputs: readonly { readonly content: unknown }[] }).inputs).map((entry) => entry.content);
    expect(aggPlain.map(shape)).toEqual([[{ id: "worker" }, { id: "worker" }, { id: "worker" }]]);
    expect(agg.map(shape)).toEqual(aggPlain.map(shape));
    expect(held.order.filter((id) => id === "agg")).toHaveLength(aggPlain.length);
    expect(Math.min(...superstepOf(result, "agg"))).toBeGreaterThan(only(result, "slow3"));
  });

  it("two deferred steps that become ready together run in the same last round", async () => {
    const { step } = recorder();
    const workflow = defineWorkflow({
      id: "defer-two", name: "Defer two", outputNodeId: "second",
      steps: [inputStep("input"), step("y"), step("y2"), step("y3"), step("first", { defer: true }), step("second", { defer: true })],
      edges: edges(["input", "y"], ["y", "y2"], ["y2", "y3"], ["input", "first"], ["input", "second"])
    });
    const result = await createOmega({ trace: new InMemoryTraceSink() }).runWorkflow(workflow, "go");
    expect(result.status).toBe("succeeded");
    expect(only(result, "first")).toBe(only(result, "second"));
    expect(only(result, "first")).toBeGreaterThan(only(result, "y3"));
  });

  it("a deferred step's successor runs after it, and nothing runs twice", async () => {
    const { order, step } = recorder();
    const workflow = defineWorkflow({
      id: "defer-successor", name: "Defer successor", outputNodeId: "report",
      steps: [inputStep("input"), step("y"), step("y2"), step("y3"), step("final", { defer: true }), step("report")],
      edges: edges(["input", "y"], ["y", "y2"], ["y2", "y3"], ["input", "final"], ["final", "report"])
    });
    const result = await createOmega({ trace: new InMemoryTraceSink() }).runWorkflow(workflow, "go");
    expect(result.status).toBe("succeeded");
    expect(order).toEqual(["y", "y2", "y3", "final", "report"]);
    expect(only(result, "final")).toBeGreaterThan(only(result, "y3"));
    expect(only(result, "report")).toBeGreaterThan(only(result, "final"));
  });

  it("a frozen definition with a deferred step takes the general scan and keeps the hold", async () => {
    const deepFreeze = <T>(value: T): T => {
      if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
        for (const key of Reflect.ownKeys(value)) {
          const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
          if (Object.hasOwn(descriptor, "value")) deepFreeze(descriptor.value);
        }
        Object.freeze(value);
      }
      return value;
    };
    const decision = (id: string, defer?: boolean) => ({ id, kind: "decision", config: { input: 1 }, ...(defer === true ? { defer } : {}) });
    const frozen: AgentWorkflow = deepFreeze({
      id: "frozen-defer", name: "Frozen defer",
      nodes: [decision("a"), decision("b"), decision("b2"), decision("b3"), decision("final", true)],
      edges: [["a", "b"], ["b", "b2"], ["b2", "b3"], ["a", "final"]].map(([source, target], index) => ({ id: `e${index}`, source: source!, target: target! }))
    } as AgentWorkflow);
    expect(frontier.createWorkflowFrontier(frozen, new Set(), new Set(), new Set())).toBeUndefined();
    const result = await new AgentWorkflowRunner({ runtime: new OmegaRuntime() }).run(frozen, { input: "go" });
    expect(result.status).toBe("succeeded");
    expect(only(result, "final")).toBeGreaterThan(only(result, "b3"));
  });

  it("a fork that re-routes an edited output holds the deferred step while other steps are ready", async () => {
    const FAST = JSON.stringify({ route: "fast" });
    const SLOW = JSON.stringify({ route: "slow" });
    const route = agent({ id: "route-agent", name: "Route", model: "defer-fork-scripted", instructions: "Route.", memory: false });
    const workflow = defineWorkflow({
      id: "defer-fork", name: "Defer fork",
      steps: [inputStep("input"), agentStep("route", route), decisionStep("fast"), decisionStep("slow"), decisionStep("audit", { defer: true }), outputStep("final")],
      edges: [
        workflowEdge("input", "route"),
        workflowEdge("route", "fast", { kind: "branch", condition: { path: "output.content", equals: FAST } }),
        workflowEdge("route", "slow", { kind: "branch", condition: { path: "output.content", equals: SLOW } }),
        workflowEdge("route", "audit"),
        workflowEdge("fast", "final"), workflowEdge("slow", "final"), workflowEdge("audit", "final")
      ]
    });
    const app = createOmega({ providers: [scriptedModel({ id: "defer-fork-scripted", turns: [FAST, FAST] })], trace: new InMemoryTraceSink() });
    const parent = await app.runWorkflow(workflow, { question: "where?" });
    const at = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("route"))!;
    const source = { workflow: workflow.workflow, input: { input: { question: "where?" } }, steps: parent.steps, checkpoints: parent.checkpoints };
    const fork = planWorkflowFork({
      source, workflow: workflow.workflow, checkpointId: at.id, patch: [{ nodeId: "route", op: "replace" as const, path: "/content", value: SLOW }]
    });
    expect(fork.frontier).toEqual(["slow"]);
  });

  it("a deferred approval held beside a deferred step is released alone, and the step runs once after the resume", async () => {
    const { order, step } = recorder();
    const workflow = defineWorkflow({
      id: "defer-gate", name: "Defer gate", outputNodeId: "audit",
      steps: [inputStep("input"), approvalStep("approve", { approvalId: "approve", defer: true }), step("ship"), step("audit", { defer: true })],
      edges: edges(["input", "approve"], ["approve", "ship"], ["input", "audit"])
    });
    const app = createOmega({ trace: new InMemoryTraceSink() });
    const waiting = await app.runWorkflow(workflow, "go");
    expect(waiting.status).toBe("waiting");
    expect(waiting.steps.some((item) => item.nodeId === "audit")).toBe(false);
    expect(order).toEqual([]);
    const resumed = await app.resumeWorkflow(workflow, "go", {
      metadata: { workflowApprovals: { approve: true } },
      checkpoint: waiting.checkpoints.at(-1)!, previousSteps: waiting.steps, previousCheckpoints: waiting.checkpoints
    });
    expect(resumed.status).toBe("succeeded");
    expect(order).toEqual(["ship", "audit"]);
  });

  it("a fork whose ready steps are all deferred plans the deferred approval alone", async () => {
    const FAST = JSON.stringify({ route: "fast" });
    const SLOW = JSON.stringify({ route: "slow" });
    const route = agent({ id: "gate-route-agent", name: "Route", model: "defer-gate-fork-scripted", instructions: "Route.", memory: false });
    const workflow = defineWorkflow({
      id: "defer-gate-fork", name: "Defer gate fork",
      steps: [inputStep("input"), agentStep("route", route), decisionStep("fast"), approvalStep("gate", { approvalId: "gate", defer: true }), decisionStep("note", { defer: true })],
      edges: [
        workflowEdge("input", "route"),
        workflowEdge("route", "fast", { kind: "branch", condition: { path: "output.content", equals: FAST } }),
        workflowEdge("route", "gate", { kind: "branch", condition: { path: "output.content", equals: SLOW } }),
        workflowEdge("route", "note")
      ]
    });
    const app = createOmega({ providers: [scriptedModel({ id: "defer-gate-fork-scripted", turns: [FAST, FAST] })], trace: new InMemoryTraceSink() });
    const parent = await app.runWorkflow(workflow, { question: "where?" });
    const at = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("route"))!;
    const source = { workflow: workflow.workflow, input: { input: { question: "where?" } }, steps: parent.steps, checkpoints: parent.checkpoints };
    const fork = planWorkflowFork({
      source, workflow: workflow.workflow, checkpointId: at.id, patch: [{ nodeId: "route", op: "replace" as const, path: "/content", value: SLOW }]
    });
    expect(fork.frontier).toEqual(["gate"]);
  });

  it("an invalid defer value names the step builder in its TypeError", () => {
    const { rec } = recorder();
    expect(() => toolStep("x", rec, { defer: "yes" as unknown as boolean })).toThrow("toolStep: defer must be true or false.");
    expect(() => approvalStep("a", { defer: 1 as unknown as boolean })).toThrow("approvalStep: defer must be true or false.");
  });

  it("defer accepts only true or false: the step builder throws TypeError and validation reports defer_invalid", () => {
    const { rec } = recorder();
    expect(() => toolStep("x", rec, { defer: "yes" as unknown as boolean })).toThrow(TypeError);
    expect(() => toolStep("x", rec, { defer: "yes" as unknown as boolean })).toThrow("defer must be true or false.");
    const node = { id: "n", kind: "decision", defer: 1 } as unknown as AgentWorkflowNode;
    const issues = validateAgentWorkflow({ id: "w", name: "w", nodes: [{ id: "input", kind: "input" }, node], edges: [{ id: "e", source: "input", target: "n" }] });
    expect(issues).toContainEqual({ severity: "error", path: "$.nodes[1].defer", message: "defer must be true or false.", nodeId: "n", code: "defer_invalid" });
    expect(Object.hasOwn(toolStep("y", rec, { defer: false }).node, "defer")).toBe(false);
    expect(toolStep("z", rec, { defer: true }).node).toMatchObject({ defer: true });
  });
});
