// A workflowInterrupt() answer belongs to one pass of the loops around its tool step. In nested loops (the step in an
// inner loop, the step in an outer loop that holds an inner one, or a child workflow run in a loop of its parent) each
// pass asks again under its own key; a resume answers only the pass that paused. Keys outside loops and in a single,
// non-nested loop keep their spelling (controls).
import { describe, expect, it } from "vitest";
import { defineTool, OmegaRuntime, ToolRegistry, workflowInterrupt } from "./index.js";
import type { JsonObject, JsonValue } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowNode, type AgentWorkflowRunOutput } from "./workflow.js";

const until = { path: "output.content.stop", equals: true };
const noop = (id: string): AgentWorkflowNode => ({ id, kind: "tool", config: { tool: "noop", arguments: { id } } });
const refund = (id: string): AgentWorkflowNode => ({ id, kind: "tool", config: { tool: "refund", arguments: { amount: 40 } } });
const json = (workflow: AgentWorkflow) => workflow as unknown as JsonObject;

/** `refund` asks once per run and records each refund it makes with the answer it got; `noop` records nothing. */
function setup() {
  const runs: string[] = [];
  const refunds: JsonValue[] = [];
  const tools = new ToolRegistry()
    .register(defineTool({
      name: "refund", description: "Refund 40 USD after a person says yes.", inputSchema: { type: "object", properties: { amount: { type: "number" } } },
      execute() {
        runs.push("ran");
        const answer = workflowInterrupt({ ask: "Refund 40 USD?" });
        refunds.push(answer);
        return { refunded: answer, stop: false };
      }
    }))
    .register(defineTool({
      name: "noop", description: "Do nothing.", inputSchema: { type: "object", properties: { id: { type: "string" } } },
      execute(input) { return { id: String(input.id), stop: false }; }
    }));
  const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools, autoTracing: false }) });
  return { runner, runs, refunds };
}

/** `in → a → b → c`, an inner loop `b → b` (2 passes) inside an outer loop `c → a` (2 passes), and a fallback to `out`. */
function nested(nodes: { readonly a?: AgentWorkflowNode; readonly b?: AgentWorkflowNode } = {}): AgentWorkflow {
  const a = nodes.a ?? noop("a");
  const b = nodes.b ?? noop("b");
  return {
    id: "nested-refund", name: "nested refund", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, a, b, noop("c"), { id: "out", kind: "output" }],
    edges: [
      { id: "in-a", source: "in", target: a.id }, { id: "a-b", source: a.id, target: b.id }, { id: "b-c", source: b.id, target: "c" },
      { id: "inner", source: b.id, target: b.id, loop: { until, maxPasses: 2 } },
      { id: "outer", source: "c", target: a.id, loop: { until, maxPasses: 2 } },
      { id: "c-out", source: "c", target: "out", kind: "fallback" }
    ]
  };
}

/** `in → <step> → review`, one loop `review → <step>` (2 passes), and a fallback to `out`. */
function single(step: AgentWorkflowNode): AgentWorkflow {
  return {
    id: "single-refund", name: "single refund", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, step, noop("review"), { id: "out", kind: "output" }],
    edges: [
      { id: "in-step", source: "in", target: step.id }, { id: "step-review", source: step.id, target: "review" },
      { id: "again", source: "review", target: step.id, loop: { until, maxPasses: 2 } },
      { id: "review-out", source: "review", target: "out", kind: "fallback" }
    ]
  };
}

/** A child workflow `in → t → out`, its tool step `t` the refund; with `loop`, `t` also loops on itself (2 passes). */
function child(loop = false): AgentWorkflow {
  return {
    id: "refund-child", name: "refund child", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, refund("t"), { id: "out", kind: "output" }],
    edges: [
      { id: "in-t", source: "in", target: "t" }, { id: "t-out", source: "t", target: "out", ...(loop ? { kind: "fallback" as const } : {}) },
      ...(loop ? [{ id: "t-again", source: "t", target: "t", loop: { until, maxPasses: 2 } }] : [])
    ]
  };
}

const workflowStep = (id: string, graph: AgentWorkflow): AgentWorkflowNode => ({ id, kind: "workflow", config: { workflow: json(graph) } });
const keyOf = (run: AgentWorkflowRunOutput) => [...run.steps].reverse().find((step) => step.status === "waiting")?.waiting?.resumeKey;

/** Runs `workflow`, then answers each pause under its own key (keeping earlier answers in the bag) until it stops waiting. */
async function answerEach(runner: AgentWorkflowRunner, workflow: AgentWorkflow, limit = 8) {
  const answers: Record<string, JsonValue> = {};
  const keys: unknown[] = [];
  let run = await runner.run(workflow, { input: "order-7" });
  while (run.status === "waiting" && keys.length < limit) {
    const key = String(keyOf(run));
    keys.push(key);
    answers[key] = `yes-${keys.length}`;
    run = await runner.resume(workflow, { input: "order-7", metadata: { workflowResumes: { ...answers } } }, { checkpoint: run.checkpoints.at(-1)! });
  }
  return { run, keys };
}

describe("workflowInterrupt() in nested loops asks again on every pass", () => {
  it("RED: the second pass of the inner loop pauses under a new key instead of reusing the first pass's answer", async () => {
    const { runner, runs, refunds } = setup();
    const workflow = nested({ b: refund("b") });
    const first = await runner.run(workflow, { input: "order-7" });
    expect(first.status).toBe("waiting");
    const firstKey = String(keyOf(first));
    const second = await runner.resume(workflow, { input: "order-7", metadata: { workflowResumes: { [firstKey]: "yes" } } }, { checkpoint: first.checkpoints.at(-1)! });
    expect(refunds).toEqual(["yes"]);
    expect(second.status).toBe("waiting");
    expect(keyOf(second)).not.toBe(firstKey);
    expect([firstKey, keyOf(second)]).toEqual(["b#pass1.1:interrupt:0", "b#pass1.2:interrupt:0"]);
    expect(runs).toHaveLength(3);
  });

  it("RED: the next outer pass pauses its inner loop's first pass again under a new key", async () => {
    const { runner, refunds } = setup();
    const workflow = nested({ b: refund("b") });
    const first = await runner.run(workflow, { input: "order-7" });
    const answers: Record<string, JsonValue> = { [String(keyOf(first))]: "yes-1" };
    const second = await runner.resume(workflow, { input: "order-7", metadata: { workflowResumes: { ...answers } } }, { checkpoint: first.checkpoints.at(-1)! });
    expect(second.status).toBe("waiting");
    answers[String(keyOf(second))] = "yes-2";
    const third = await runner.resume(workflow, { input: "order-7", metadata: { workflowResumes: { ...answers } } }, { checkpoint: second.checkpoints.at(-1)! });
    expect(refunds).toEqual(["yes-1", "yes-2"]);
    expect(third.status).toBe("waiting");
    expect(Object.keys(answers)).not.toContain(keyOf(third));
    expect(keyOf(third)).toBe("b#pass2.1:interrupt:0");
  });

  it("RED: a tool step in an outer loop that holds an inner loop asks again on the next outer pass", async () => {
    const { runner, refunds } = setup();
    const workflow = nested({ a: refund("a") });
    const first = await runner.run(workflow, { input: "order-7" });
    expect(first.status).toBe("waiting");
    const firstKey = String(keyOf(first));
    const second = await runner.resume(workflow, { input: "order-7", metadata: { workflowResumes: { [firstKey]: "yes" } } }, { checkpoint: first.checkpoints.at(-1)! });
    expect(refunds).toEqual(["yes"]);
    expect(second.status).toBe("waiting");
    expect(keyOf(second)).not.toBe(firstKey);
    expect([firstKey, keyOf(second)]).toEqual(["a#pass1:interrupt:0", "a#pass2:interrupt:0"]);
  });

  it("RED: answering every pause once refunds once per pass, each with its own answer, under four distinct keys", async () => {
    const { runner, runs, refunds } = setup();
    const { run, keys } = await answerEach(runner, nested({ b: refund("b") }));
    expect(run.status).toBe("succeeded");
    expect(keys).toEqual(["b#pass1.1:interrupt:0", "b#pass1.2:interrupt:0", "b#pass2.1:interrupt:0", "b#pass2.2:interrupt:0"]);
    expect(refunds).toEqual(["yes-1", "yes-2", "yes-3", "yes-4"]);
    // Each pass runs the tool twice: once to pause, once with its answer.
    expect(runs).toHaveLength(8);
  });

  it("RED: a child workflow run in nested loops asks again on each pass, its lifted key carrying the parent's passes", async () => {
    const { runner, refunds } = setup();
    const { run, keys } = await answerEach(runner, nested({ b: workflowStep("b", child()) }));
    expect(run.status).toBe("succeeded");
    expect(keys).toEqual(["b/t:interrupt:0#pass1.1", "b/t:interrupt:0#pass1.2", "b/t:interrupt:0#pass2.1", "b/t:interrupt:0#pass2.2"]);
    expect(refunds).toEqual(["yes-1", "yes-2", "yes-3", "yes-4"]);
  });

  it("RED: a tool step in a child's own loop, the child run in a loop of its parent, asks again on the child's next pass", async () => {
    const { runner, refunds } = setup();
    const { run, keys } = await answerEach(runner, single(workflowStep("pay", child(true))));
    expect(run.status).toBe("succeeded");
    expect(keys).toEqual(["pay/t#pass1:interrupt:0#pass1", "pay/t#pass2:interrupt:0#pass1", "pay/t#pass1:interrupt:0#pass2", "pay/t#pass2:interrupt:0#pass2"]);
    expect(refunds).toEqual(["yes-1", "yes-2", "yes-3", "yes-4"]);
  });
});

describe("controls: keys outside loops and in a single, non-nested loop keep their spelling", () => {
  it("control: a tool step outside any loop pauses under lookupOrder:interrupt:0 and uses its answer once", async () => {
    const { runner, runs, refunds } = setup();
    const workflow: AgentWorkflow = {
      id: "refund", name: "Refund", entryNodeIds: ["input"], outputNodeId: "final",
      nodes: [{ id: "input", kind: "input" }, refund("lookupOrder"), { id: "final", kind: "output" }],
      edges: [{ id: "input-lookup", source: "input", target: "lookupOrder" }, { id: "lookup-final", source: "lookupOrder", target: "final" }]
    };
    const { run, keys } = await answerEach(runner, workflow);
    expect(run.status).toBe("succeeded");
    expect(keys).toEqual(["lookupOrder:interrupt:0"]);
    expect(refunds).toEqual(["yes-1"]);
    expect(runs).toHaveLength(2);
  });

  it("control: a tool step in a single, non-nested loop pauses under <step>#pass<N>:interrupt:0, once per pass", async () => {
    const { runner, refunds } = setup();
    const { run, keys } = await answerEach(runner, single(refund("charge")));
    expect(run.status).toBe("succeeded");
    expect(keys).toEqual(["charge#pass1:interrupt:0", "charge#pass2:interrupt:0"]);
    expect(refunds).toEqual(["yes-1", "yes-2"]);
  });

  it("control: a child workflow run in a single loop lifts its pause as <step>/<key>#pass<N>, once per pass", async () => {
    const { runner, refunds } = setup();
    const { run, keys } = await answerEach(runner, single(workflowStep("pay", child())));
    expect(run.status).toBe("succeeded");
    expect(keys).toEqual(["pay/t:interrupt:0#pass1", "pay/t:interrupt:0#pass2"]);
    expect(refunds).toEqual(["yes-1", "yes-2"]);
  });
});
