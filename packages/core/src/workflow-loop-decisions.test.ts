// A decision kept by its id never answers more than one loop pass. In a single loop, a wait or approval step in a child
// workflow or a map item reads its answer per pass (`<step>/<key>#pass<N>`). Validation refuses every step in a loop
// body that would read one by id and that the graph shows (such a step under nested loops, at any depth, and a handoff
// into the body from an agent declared inline with requireApproval); the runner refuses the rest where it reads the
// decision (a handoff policy of an agent registered with the runner), in the loop's own graph and in a child run inside
// the loop. Regression tests for the shapes a review found accepted, where one approval answered 3 passes.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { EchoModelProvider, ProviderRegistry } from "./models.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { AgentSpec, JsonObject } from "./types.js";
import { AgentWorkflowRunner, validateAgentWorkflow, type AgentWorkflow, type AgentWorkflowNode, type AgentWorkflowRunInput } from "./workflow.js";

/** A runtime whose `step` tool records each call and answers `{ stop: false }`: a loop decided by it never ends early. */
function stepRuntime() {
  const calls: string[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools: new ToolRegistry().register(defineTool({
      name: "step", description: "Record the call.", inputSchema: { type: "object", properties: { id: { type: "string" } } },
      execute(input) {
        calls.push(String(input.id));
        return { id: String(input.id), stop: false };
      }
    }))
  });
  return { calls, runtime };
}

const step = (id: string): AgentWorkflowNode => ({ id, kind: "tool", config: { tool: "step", arguments: { id } } });
const until = { path: "output.content.stop", equals: true };
const errors = (workflow: AgentWorkflow) => validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error").map((issue) => issue.message);
const json = (workflow: AgentWorkflow) => workflow as unknown as JsonObject;

const analystSpec = { id: "analyst", name: "Analyst", instructions: "Analyze the input.", model: "echo" };
const reviewerSpec = { id: "reviewer", name: "Reviewer", instructions: "Review the prior step.", model: "echo" };
const gatedPolicy = [{ toAgentId: "reviewer", requireApproval: true }];

/** `in → <inner> → review`, a loop "again" from review back to `<inner>` (max 3, never met) and a fallback to `out`. */
function loopAround(inner: AgentWorkflowNode): AgentWorkflow {
  return {
    id: "loop", name: "loop", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, inner, step("review"), { id: "out", kind: "output" }],
    edges: [
      { id: "in-inner", source: "in", target: inner.id }, { id: "inner-review", source: inner.id, target: "review" },
      { id: "again", source: "review", target: inner.id, loop: { until, maxPasses: 3 } },
      { id: "review-out", source: "review", target: "out", kind: "fallback" }
    ]
  };
}

/** A child workflow `in → fetch → <gate> → charge → out`. */
function gatedChild(gate: AgentWorkflowNode): AgentWorkflow {
  return {
    id: "pay", name: "pay", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, step("fetch"), gate, step("charge"), { id: "out", kind: "output" }],
    edges: [
      { id: "in-fetch", source: "in", target: "fetch" }, { id: "fetch-gate", source: "fetch", target: gate.id },
      { id: "gate-charge", source: gate.id, target: "charge" }, { id: "charge-out", source: "charge", target: "out" }
    ]
  };
}

/** `in → analyze → review → check`, a loop "again" from check back to analyze, and agents given by `analyze` and `review`. */
function handoffLoop(analyze: JsonObject, review: JsonObject): AgentWorkflow {
  return {
    id: "handoff-loop", name: "handoff loop", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, { id: "analyze", kind: "agent", config: analyze }, { id: "review", kind: "agent", config: review },
      step("check"), { id: "out", kind: "output" }],
    edges: [
      { id: "in-analyze", source: "in", target: "analyze" }, { id: "analyze-review", source: "analyze", target: "review" },
      { id: "review-check", source: "review", target: "check" }, { id: "again", source: "check", target: "analyze", loop: { until, maxPasses: 3 } },
      { id: "check-out", source: "check", target: "out", kind: "fallback" }
    ]
  };
}

const tail = "kept by its id, so every pass would reuse the first one: put the step before or after the loop.";

describe("validation refuses every step in a loop body that reads a decision kept by its id", () => {
  it("accepts an approval or a wait step in a workflow step's child, and an approval in a map item's child: each parks per pass", async () => {
    const approval = loopAround({ id: "payment", kind: "workflow", config: { workflow: json(gatedChild({ id: "approve", kind: "approval" })) } });
    const wait = loopAround({ id: "step", kind: "workflow", config: { workflow: json(gatedChild({ id: "pause", kind: "wait", config: { resumeKey: "hold" } })) } });
    const mapped = loopAround({ id: "step", kind: "map", config: { inputFrom: "input.items", workflow: json(gatedChild({ id: "approve", kind: "approval" })) } });
    const cases = [
      { workflow: approval, input: "go", bag: "workflowApprovals", field: "approvalId", key: "payment/approve" },
      { workflow: wait, input: "go", bag: "workflowResumes", field: "resumeKey", key: "step/hold" },
      { workflow: mapped, input: { items: [1] }, bag: "workflowApprovals", field: "approvalId", key: "step[0]/approve" }
    ] as const;
    for (const { workflow, input, bag, field, key } of cases) {
      expect(errors(workflow)).toEqual([]);
      const { calls, runtime } = stepRuntime();
      const runner = new AgentWorkflowRunner({ runtime });
      // The unqualified key answers no pass.
      const first = await runner.run(workflow, { input, metadata: { [bag]: { [key]: true } } } as AgentWorkflowRunInput);
      expect(first.status, key).toBe("waiting");
      expect(first.steps.at(-1)!.waiting?.[field]).toBe(`${key}#pass1`);
      const second = await runner.resume(workflow, { input, metadata: { [bag]: { [`${key}#pass1`]: true } } } as AgentWorkflowRunInput,
        { checkpoint: first.checkpoints.at(-1)!, previousSteps: first.steps });
      expect(second.steps.at(-1)!.waiting?.[field]).toBe(`${key}#pass2`);
      // The gated child step ran once per answered pass, then parked again before charging.
      expect(calls.filter((id) => id === "charge")).toHaveLength(1);
    }
  });

  it("at any depth, naming every decision and the key the run would read it under, when the loops nest", () => {
    const deepest = gatedChild({ id: "approve", kind: "approval", config: { approvalId: "sign-off" } });
    const middle: AgentWorkflow = {
      id: "middle", name: "middle", entryNodeIds: ["in"],
      nodes: [{ id: "in", kind: "input" }, { id: "each", kind: "map", config: { workflow: json(deepest) } }, { id: "hold", kind: "wait" }],
      edges: [{ id: "in-each", source: "in", target: "each" }, { id: "each-hold", source: "each", target: "hold" }]
    };
    const single = loopAround({ id: "outer", kind: "workflow", config: { workflow: json(middle) } });
    expect(errors(single)).toEqual([]);
    // An inner loop around the step makes every pass key ambiguous: refused as before.
    const nested: AgentWorkflow = { ...single, edges: [...single.edges, { id: "inner", source: "outer", target: "outer", loop: { until, maxPasses: 2 } }] };
    expect(errors(nested)).toContain(
      `"outer" is a workflow step inside the loop "inner" (outer → … → outer), and its child workflow has an approval step ("outer/each[<item>]/sign-off") ` +
        `and a wait step ("outer/hold"). Each answer is ${tail}`
    );
  });

  it("a handoff into the loop body from an agent declared inline with requireApproval, the loop edge's own handoff included", async () => {
    const workflow = handoffLoop({ agent: { ...analystSpec, handoffPolicies: gatedPolicy } }, { agent: reviewerSpec });
    expect(errors(workflow)).toEqual([
      'Edge "analyze-review" hands off from agent "analyst" to agent "reviewer" in "review", inside the loop "again" (analyze → … → check), and that route ' +
        'requires approval ("handoff:analyze-review"). The approval is kept by the edge\'s id, so every pass would reuse the first one: put the handoff before or after the loop.'
    ]);
    const { calls, runtime } = stepRuntime();
    await expect(new AgentWorkflowRunner({ runtime }).run(workflow, { input: "go" })).rejects.toThrow(/Invalid AgentWorkflow/);
    expect(calls).toEqual([]);
    // A loop edge between two agents is a handoff too: from pass 2 its route would ask for approval under its id.
    const backToWriter: AgentWorkflow = {
      id: "back", name: "back", entryNodeIds: ["in"],
      nodes: [{ id: "in", kind: "input" }, { id: "draft", kind: "agent", config: { agent: analystSpec } },
        { id: "review", kind: "agent", config: { agent: { ...reviewerSpec, handoffPolicies: [{ toAgentId: "analyst", requireApproval: true }] } } }],
      edges: [{ id: "in-draft", source: "in", target: "draft" }, { id: "draft-review", source: "draft", target: "review" },
        { id: "revise", source: "review", target: "draft", loop: { until, maxPasses: 2 } }]
    };
    expect(errors(backToWriter)).toEqual([expect.stringContaining('Edge "revise" hands off from agent "reviewer" to agent "analyst" in "draft", inside the loop "revise"')]);
    // The same handoff inside a child workflow step in the body.
    const child: AgentWorkflow = { ...handoffLoop({ agent: { ...analystSpec, handoffPolicies: gatedPolicy } }, { agent: reviewerSpec }), id: "child", edges: [
      { id: "in-analyze", source: "in", target: "analyze" }, { id: "analyze-review", source: "analyze", target: "review" }, { id: "review-check", source: "review", target: "check" }
    ] };
    expect(errors(loopAround({ id: "sub", kind: "workflow", config: { workflow: json(child) } }))).toEqual([
      `"sub" is a workflow step inside the loop "again" (sub → … → review), and its child workflow has a handoff that requires approval ("sub/handoff:analyze-review"). Its answer is ${tail}`
    ]);
  });

  it("a loop edge whose route is review_required (no requireApproval) is refused like one that requires approval", () => {
    const reviewed: AgentWorkflow = {
      id: "back", name: "back", entryNodeIds: ["in"],
      nodes: [{ id: "in", kind: "input" }, { id: "draft", kind: "agent", config: { agent: analystSpec } },
        { id: "review", kind: "agent", config: { agent: { ...reviewerSpec, handoffPolicies: [{ toAgentId: "analyst", trustLevel: "review_required" }] } } }],
      edges: [{ id: "in-draft", source: "in", target: "draft" }, { id: "draft-review", source: "draft", target: "review" },
        { id: "revise", source: "review", target: "draft", loop: { until, maxPasses: 2 } }]
    };
    expect(errors(reviewed)).toEqual([expect.stringContaining('Edge "revise" hands off from agent "reviewer" to agent "analyst" in "draft", inside the loop "revise"')]);
  });

  it("accepts the same steps outside a loop body, and handoffs that need no approval inside one", () => {
    const outside: AgentWorkflow = {
      id: "outside", name: "outside", entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "pay", kind: "workflow", config: { workflow: json(gatedChild({ id: "approve", kind: "approval" })) } },
        step("a"), step("b"), { id: "out", kind: "output" }],
      edges: [{ id: "in-pay", source: "in", target: "pay" }, { id: "pay-a", source: "pay", target: "a" }, { id: "a-b", source: "a", target: "b" },
        { id: "again", source: "b", target: "a", loop: { until, maxPasses: 3 } }, { id: "b-out", source: "b", target: "out", kind: "fallback" }]
    };
    expect(errors(outside)).toEqual([]);
    for (const policies of [[{ toAgentId: "reviewer", requireApproval: false }], [{ toAgentId: "someone-else", requireApproval: true }], []]) {
      expect(errors(handoffLoop({ agent: { ...analystSpec, handoffPolicies: policies } }, { agent: reviewerSpec }))).toEqual([]);
    }
  });
});

describe("the runner refuses, where it reads a decision, a step in a loop that validation could not see", () => {
  const gated: AgentSpec = { ...analystSpec, handoffPolicies: gatedPolicy };
  const reviewer: AgentSpec = reviewerSpec;
  const approved = { metadata: { workflowApprovals: { "handoff:analyze-review": true, "sub/handoff:analyze-review": true, "each[0]/handoff:analyze-review": true } } };

  it("a handoff with requireApproval between agents registered with the runner, even with its approval supplied", async () => {
    const workflow = handoffLoop({ agentId: "analyst" }, { agentId: "reviewer" });
    expect(errors(workflow)).toEqual([]);
    for (const input of [{ input: "go" }, { input: "go", ...approved }]) {
      const { calls, runtime } = stepRuntime();
      const run = await new AgentWorkflowRunner({ runtime, agents: [gated, reviewer] }).run(workflow, input);
      expect(run.status).toBe("failed");
      const review = run.steps.filter((item) => item.nodeId === "review");
      expect(review.map((item) => item.status)).toEqual(["failed"]);
      expect(review[0]!.runtimeRunId).toBeUndefined();
      expect(review[0]!.error).toBe('The handoff "analyze-review" into "review" requires approval and runs inside the loop "again". Its decision is kept under ' +
        '"handoff:analyze-review", not per pass, so every pass would reuse the first one: a step that waits for a decision can\'t run in a loop. Put it before or after the loop.');
      expect(calls).toEqual([]);
      expect(run.stopReason?.kind).toBe("failed");
    }
  });

  it("the same handoff in a child run of a workflow step or a map item inside the loop", async () => {
    const child: AgentWorkflow = {
      id: "child", name: "child", entryNodeIds: ["in"], outputNodeId: "review",
      nodes: [{ id: "in", kind: "input" }, { id: "analyze", kind: "agent", config: { agentId: "analyst" } }, { id: "review", kind: "agent", config: { agentId: "reviewer" } }],
      edges: [{ id: "in-analyze", source: "in", target: "analyze" }, { id: "analyze-review", source: "analyze", target: "review" }]
    };
    const cases = [
      { workflow: loopAround({ id: "sub", kind: "workflow", config: { workflow: json(child) } }), input: "go", via: '"sub"', key: "sub/handoff:analyze-review" },
      { workflow: loopAround({ id: "each", kind: "map", config: { workflow: json(child) } }), input: ["go"], via: '"each[0]"', key: "each[0]/handoff:analyze-review" }
    ];
    for (const { workflow, input, via, key } of cases) {
      expect(errors(workflow)).toEqual([]);
      const { calls, runtime } = stepRuntime();
      const run = await new AgentWorkflowRunner({ runtime, agents: [gated, reviewer] }).run(workflow, { input, ...approved } as AgentWorkflowRunInput);
      expect(run.status, via).toBe("failed");
      const inner = run.steps.find((item) => item.nodeId === workflow.nodes[1]!.id);
      expect(inner?.status).toBe("failed");
      expect(inner?.error).toContain(`The handoff "analyze-review" into "review" requires approval and runs inside the loop "again" (by way of ${via}). ` +
        `Its decision is kept under "${key}", not per pass`);
      expect(calls).toEqual([]);
    }
  });

  it("a registered requireApproval route on the loop edge itself: pass 1 runs, and the run fails closed when pass 2 would ask", async () => {
    const backToWriter: AgentWorkflow = {
      id: "back", name: "back", entryNodeIds: ["in"],
      nodes: [{ id: "in", kind: "input" }, { id: "draft", kind: "agent", config: { agentId: "analyst" } }, { id: "review", kind: "agent", config: { agentId: "reviewer" } }],
      edges: [{ id: "in-draft", source: "in", target: "draft" }, { id: "draft-review", source: "draft", target: "review" },
        { id: "revise", source: "review", target: "draft", loop: { until, maxPasses: 3 } }]
    };
    expect(errors(backToWriter)).toEqual([]);
    const gatedBack: AgentSpec = { ...reviewerSpec, handoffPolicies: [{ toAgentId: "analyst", requireApproval: true }] };
    const { runtime } = stepRuntime();
    const run = await new AgentWorkflowRunner({ runtime, agents: [analystSpec, gatedBack] })
      .run(backToWriter, { input: "go", metadata: { workflowApprovals: { "handoff:revise": true } } });
    expect(run.status).toBe("failed");
    // The loop edge is first matched when pass 2 starts, so that is where the route's approval would be read: refused there.
    expect(run.steps.map((item) => `${item.nodeId}:${item.status}`)).toEqual(["in:succeeded", "draft:succeeded", "review:succeeded", "draft:failed"]);
    expect(run.steps.at(-1)!.runtimeRunId).toBeUndefined();
    expect(run.steps.at(-1)!.error).toContain('The handoff "revise" into "draft" requires approval and runs inside the loop "revise". Its decision is kept under "handoff:revise"');
  });

  it("outside a loop the registered handoff still waits for its approval, then runs once", async () => {
    const workflow: AgentWorkflow = {
      ...handoffLoop({ agentId: "analyst" }, { agentId: "reviewer" }),
      edges: [{ id: "in-analyze", source: "in", target: "analyze" }, { id: "analyze-review", source: "analyze", target: "review" },
        { id: "review-check", source: "review", target: "check" }, { id: "check-out", source: "check", target: "out" }]
    };
    const { runtime } = stepRuntime();
    const runner = new AgentWorkflowRunner({ runtime, agents: [gated, reviewer] });
    const parked = await runner.run(workflow, { input: "go" });
    expect(parked.status).toBe("waiting");
    const resumed = await runner.resume(workflow, { input: "go", ...approved }, { checkpoint: parked.checkpoints.at(-1)!, previousSteps: parked.steps });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.filter((item) => item.nodeId === "review" && item.status === "succeeded")).toHaveLength(1);
  });
});
