// Fork plans of nested loops, checked against what a replay or a fork actually runs. A plan says, per loop, at most how
// many more times its deciding node runs (`remainingPasses`). Here every checkpoint plan is replayed (and, where a
// deciding node finished in that step, forked with its exit flipped) and the deciding node's runs are counted:
//   - never more than planned, on every generated graph (exit conditions at random, branches that skip nodes);
//   - exactly as planned when no exit condition holds and no branch skips a node (the worst case is the real one).
// Graphs are generated with loops nested 1 to 4 deep (seeded, so every failure reproduces), with loops side by side
// inside them. A fixed graph pins the depth-3 counts a verifier measured (planned 8 where 16 ran, before the fix).
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { EchoModelProvider, ProviderRegistry } from "./models.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { AgentWorkflowRunner, validateAgentWorkflow, type AgentWorkflow, type AgentWorkflowEdge, type AgentWorkflowRunOutput } from "./workflow.js";
import { planWorkflowFork, type WorkflowForkPlan } from "./workflow-fork.js";
import { workflowLoopGraph } from "./workflow-loop-graph.js";

type Rng = () => number;
const lcg = (seed: number): Rng => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const until = { path: "output.content.stop", equals: true };
const step = (id: string) => ({ id, kind: "tool" as const, config: { tool: "step", arguments: { id } } });

/** A runner whose `step` tool records each call and answers `{ stop }`: true with `stopChance` (seeded). */
function stepRunner(stopChance: number, seed: number) {
  const rnd = lcg(seed);
  const calls: string[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools: new ToolRegistry().register(defineTool({
      name: "step", description: "Record the call.", inputSchema: { type: "object", properties: { id: { type: "string" } } },
      execute(input) { calls.push(String(input.id)); return { id: String(input.id), stop: stopChance > 0 && rnd() < stopChance }; }
    }))
  });
  return { calls, runner: new AgentWorkflowRunner({ runtime, maxSupersteps: 10_000 }) };
}

const sourceOf = (workflow: AgentWorkflow, run: AgentWorkflowRunOutput) => ({ workflow, input: { input: "go" }, steps: run.steps, checkpoints: run.checkpoints });

/** The `stop` a step's output answered (a tool step's output is `{ content: { id, stop } }`). */
function stopOf(output: unknown): boolean {
  const content = typeof output === "object" && output !== null ? (output as { content?: unknown }).content : undefined;
  return typeof content === "object" && content !== null && (content as { stop?: unknown }).stop === true;
}

const bump = (counts: number[], at: number) => { counts[at] = (counts[at] ?? 0) + 1; };

/** Resumes `plan` on a fresh runner and returns its tool calls, in order. */
async function replay(workflow: AgentWorkflow, plan: WorkflowForkPlan, stopChance: number, seed: number): Promise<string[]> {
  const { calls, runner } = stepRunner(stopChance, seed);
  const resumed = await runner.resume(workflow, plan.input, { checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints });
  expect(resumed.status).toBe("succeeded");
  return calls;
}

describe("fork plans of loops nested three deep", () => {
  // in → a → b → c (C: back to c, max 4) → d (B: back to b, max 3) → e (A: back to a, max 2) → out. No exit condition holds.
  const workflow: AgentWorkflow = {
    id: "nest3", name: "nest3", entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, step("a"), step("b"), step("c"), step("d"), step("e"), { id: "out", kind: "output" }],
    edges: [
      { id: "in-a", source: "in", target: "a" }, { id: "a-b", source: "a", target: "b" }, { id: "b-c", source: "b", target: "c" },
      { id: "C", source: "c", target: "c", loop: { until, maxPasses: 4 } }, { id: "c-d", source: "c", target: "d", kind: "fallback" },
      { id: "B", source: "d", target: "b", loop: { until, maxPasses: 3 } }, { id: "d-e", source: "d", target: "e", kind: "fallback" },
      { id: "A", source: "e", target: "a", loop: { until, maxPasses: 2 } }, { id: "e-out", source: "e", target: "out", kind: "fallback" }
    ]
  };

  it("says how many more passes each loop runs at every checkpoint, and a replay runs exactly that many", async () => {
    expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error")).toEqual([]);
    const { calls, runner } = stepRunner(0, 1);
    const run = await runner.run(workflow, { input: "go" });
    expect(run.status).toBe("succeeded");
    expect(calls.filter((id) => id === "c")).toHaveLength(24);
    const source = sourceOf(workflow, run);
    const planAt = (superstep: number) => planWorkflowFork({ source, workflow, checkpointId: run.checkpoints.find((item) => item.superstep === superstep && item.phase === "after_superstep")!.id });
    const loop = (plan: WorkflowForkPlan, edgeId: string) => plan.loops!.find((item) => item.edgeId === edgeId)!;

    // Step 14: A in pass 1 of 2, B in pass 3 of 3, C not reached. C runs 4 now, then 3 B passes x 4 in A's pass 2.
    const at13 = planAt(13);
    expect(loop(at13, "B")).toMatchObject({ status: "running", pass: 3, remainingPasses: 4, message: "in pass 3 of 3: runs at most 4 more passes (this one included)" });
    expect(loop(at13, "C")).toMatchObject({ status: "pending", remainingPasses: 16, message: "not reached yet: runs at most 16 passes" });
    expect(loop(planAt(17), "C")).toMatchObject({ status: "running", pass: 4, remainingPasses: 13, message: "in pass 4 of 4: runs at most 13 more passes (this one included)" });
    expect(loop(planAt(18), "C")).toMatchObject({ status: "exited", remainingPasses: 12, message: "ended: hit 4 passes; runs at most 12 more passes" });
    // Step 20: B ended inside A's pass 1. B's counters are spent: A's pass 2 starts B again for 3 passes, each running C 4 times.
    const at19 = planAt(19);
    expect(loop(at19, "A")).toMatchObject({ status: "running", pass: 1, remainingPasses: 2 });
    expect(loop(at19, "B")).toMatchObject({ status: "exited", remainingPasses: 3, message: "ended: hit 3 passes; runs at most 3 more passes" });
    expect(loop(at19, "C")).toMatchObject({ status: "exited", remainingPasses: 12, message: "ended: hit 4 passes; runs at most 12 more passes" });

    const checkpoints = run.checkpoints.filter((item) => item.phase !== "finished");
    expect(checkpoints).toHaveLength(42);
    for (const checkpoint of checkpoints) {
      const plan = planWorkflowFork({ source, workflow, checkpointId: checkpoint.id });
      const ran = await replay(workflow, plan, 0, 1);
      for (const item of plan.loops!) {
        expect(ran.filter((id) => id === item.source).length, `step ${checkpoint.superstep + 1}, loop ${item.edgeId}: ${item.message}`).toBe(item.remainingPasses);
      }
    }
  });
});

interface Nested { readonly workflow: AgentWorkflow; readonly depth: number; readonly branchy: boolean }

/**
 * A chain n0 → n1 → … with loop edges back along it. The loops nest `round % 4 + 1` deep: built from the inside out,
 * each enclosing loop starts at or before the one it holds and is decided strictly after it (a node decides one loop),
 * so the bodies nest. A node an enclosing loop adds beside the one inside may get a self loop (loops side by side).
 * Each maxPasses is 1 to 3, with each nest's product at most 24. In a `branchy` graph some chain edges are branches on
 * the step's `stop`, with a plain edge past the skipped node, so a deciding node can be skipped in a pass.
 */
function generateNested(round: number): Nested {
  const rnd = lcg(5_000 + round * 104_729);
  const depth = (round % 4) + 1;
  const branchy = round % 3 === 2;
  const intervals: { lo: number; hi: number }[] = [];
  const beside: number[] = [];
  let lo = 0;
  let hi = Math.floor(rnd() * 2);
  intervals.push({ lo, hi });
  for (let level = 1; level < depth; level += 1) {
    const left = Math.floor(rnd() * 2);
    const right = 1 + Math.floor(rnd() * 2);
    if (left === 1 && rnd() < 0.3) beside.push(lo - 1);
    if (right === 2 && rnd() < 0.4) beside.push(hi + 1);
    lo -= left;
    hi += right;
    intervals.push({ lo, hi });
  }
  const lead = Math.floor(rnd() * 2) - lo;
  const n = hi + lead + 1 + Math.floor(rnd() * 2);
  const ids = Array.from({ length: n }, (_, i) => `n${i}`);
  const sources = new Set(intervals.map((item) => item.hi + lead));
  const edges: AgentWorkflowEdge[] = [{ id: "start", source: "in", target: "n0" }];
  for (let i = 0; i + 1 < n; i += 1) {
    const skip = branchy && i + 2 < n && rnd() < 0.3;
    const kind = sources.has(i) ? { kind: "fallback" as const } : {};
    edges.push({ id: `e${i}`, source: ids[i]!, target: ids[i + 1]!, ...(skip ? { kind: "branch" as const, condition: { path: "output.content.stop", equals: rnd() < 0.5 } } : kind) });
    if (skip) edges.push({ id: `skip${i}`, source: ids[i]!, target: ids[i + 2]! });
  }
  edges.push({ id: "finish", source: ids.at(-1)!, target: "out", kind: "fallback" });
  let product = 1;
  intervals.forEach((item, level) => {
    const wanted = [1, 2, 2, 3, 3][Math.floor(rnd() * 5)]!;
    const maxPasses = Math.max(1, Math.min(wanted, Math.floor(24 / product)));
    product *= maxPasses;
    edges.push({ id: `L${level}`, source: ids[item.hi + lead]!, target: ids[item.lo + lead]!, loop: { until, maxPasses } });
  });
  for (const at of new Set(beside)) {
    if (!sources.has(at + lead)) edges.push({ id: `S${at + lead}`, source: ids[at + lead]!, target: ids[at + lead]!, loop: { until, maxPasses: 1 + Math.floor(rnd() * 2) } });
  }
  const workflow: AgentWorkflow = {
    id: `nest${round}`, name: `nest${round}`, entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, ...ids.map(step), { id: "out", kind: "output" }],
    edges
  };
  return { workflow, depth, branchy };
}

/** Up to `count` of `items`, seeded; all of them when there are no more. */
function sample<T>(items: readonly T[], count: number, rnd: Rng): T[] {
  if (items.length <= count) return [...items];
  const pool = [...items];
  const picked: T[] = [];
  while (picked.length < count) picked.push(pool.splice(Math.floor(rnd() * pool.length), 1)[0]!);
  return picked;
}

describe("property: fork plans of loops nested 1 to 4 deep", () => {
  it("a replay or fork never runs a loop's deciding node more than planned, and exactly as planned in the worst case", async () => {
    const seen = {
      graphs: 0, plans: 0, forks: 0, exactChecks: 0, boundChecks: 0, below: 0,
      byDepth: [0, 0, 0, 0, 0], exactByDepth: [0, 0, 0, 0, 0],
      // Checks at depth 3 or more where a loop between this one and the outermost is past its first pass or ended:
      // where counting only enclosing ceilings goes wrong.
      deepRestarts: 0
    };
    for (let round = 0; round < 160; round += 1) {
      // One event-loop turn per round, and no time passes. Every step here settles in memory, so without it the whole
      // property is one unbroken promise chain (85 s on 4 vCPUs) and this worker cannot read Vitest's task-update reply
      // within its 60 s deadline. With it the longest stretch is one round.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const { workflow, depth, branchy } = generateNested(round);
      const label = `round ${round} (depth ${depth}${branchy ? ", branchy" : ""}): ${JSON.stringify(workflow.edges)}`;
      expect(validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error"), label).toEqual([]);
      const graph = workflowLoopGraph(workflow)!;
      expect(Math.max(...graph.loops.map((loop) => loop.enclosing.length + 1)), label).toBe(depth);
      seen.graphs += 1;
      for (const stopChance of [0, 0.35]) {
        const exact = !branchy && stopChance === 0;
        const parent = stepRunner(stopChance, round + 1);
        const run = await parent.runner.run(workflow, { input: "go" });
        expect(run.status, label).toBe("succeeded");
        const source = sourceOf(workflow, run);
        const rnd = lcg(round * 31 + (stopChance > 0 ? 7 : 3));
        for (const checkpoint of sample(run.checkpoints.filter((item) => item.phase !== "finished"), 16, rnd)) {
          const decided = run.steps.filter((item) => item.superstep === checkpoint.superstep && item.status === "succeeded" && graph.bySource.has(item.nodeId));
          const flips = checkpoint.phase === "after_superstep" ? decided.slice(0, 1) : [];
          const plans: WorkflowForkPlan[] = [planWorkflowFork({ source, workflow, checkpointId: checkpoint.id })];
          for (const item of flips) {
            plans.push(planWorkflowFork({ source, workflow, checkpointId: checkpoint.id, patch: [{ nodeId: item.nodeId, op: "replace", path: "/content/stop", value: !stopOf(item.output) }] }));
          }
          for (const plan of plans) {
            seen.plans += 1;
            if (plan.kind === "fork") seen.forks += 1;
            const ran = await replay(workflow, plan, stopChance, round + 1_000 + checkpoint.superstep);
            for (const id of new Set(ran)) expect(plan.willRun, `${label} step ${checkpoint.superstep + 1}: ${id} ran`).toContain(id);
            const byEdge = new Map(plan.loops!.map((item) => [item.edgeId, item]));
            for (const item of plan.loops!) {
              const info = graph.byEdge.get(item.edgeId)!;
              const at = info.enclosing.length + 1;
              const count = ran.filter((id) => id === item.source).length;
              const what = `${label} ${plan.kind} at step ${checkpoint.superstep + 1}: loop ${item.edgeId} (depth ${at}) ran ${count}, plan: ${item.message}`;
              bump(seen.byDepth, at);
              if (at >= 3 && info.enclosing.slice(1).some((id) => byEdge.get(id)!.pass > 1 || byEdge.get(id)!.status === "exited")) seen.deepRestarts += 1;
              if (exact) {
                expect(count, what).toBe(item.remainingPasses);
                seen.exactChecks += 1;
                bump(seen.exactByDepth, at);
              } else {
                expect(count, what).toBeLessThanOrEqual(item.remainingPasses);
                seen.boundChecks += 1;
                if (count < item.remainingPasses) seen.below += 1;
              }
            }
          }
        }
      }
    }
    // The generator reached every case this property is about.
    expect(seen.graphs).toBe(160);
    // Measured (seeded, so the same everywhere): checks 5925 / 7572 / 5450 / 2651 at depths 1-4, of them exact 2171 /
    // 2729 / 1930 / 867; 4686 deep restarts; 2107 forks of 5925 plans; 5207 counts below the bound.
    for (const at of [1, 2, 3, 4]) {
      expect(seen.byDepth[at], `checks at depth ${at}`).toBeGreaterThan(1_000);
      expect(seen.exactByDepth[at], `exact checks at depth ${at}`).toBeGreaterThan(400);
    }
    expect(seen.deepRestarts).toBeGreaterThan(2_000);
    expect(seen.forks).toBeGreaterThan(1_000);
    expect(seen.below).toBeGreaterThan(2_000);
  }, 240_000);
});
