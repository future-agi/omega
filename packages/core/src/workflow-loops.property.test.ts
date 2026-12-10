// Property tests over generated graphs (seeded, so every failure reproduces): random DAGs of tool steps, some edges
// conditional, plus random edges back to earlier nodes that are well-formed loop edges, loop edges missing `until` or
// `maxPasses`, plain edges (an unbounded cycle), or loop edges that do not go back. Checked independently of the
// validator: a graph is accepted only when removing its well-formed loop edges leaves it acyclic; every accepted graph
// stops by itself within its declared ceiling (each node within the product of the maxPasses of the loops holding it),
// even when no exit condition ever holds; every rejected graph with an unbounded cycle names one, and every cycle an
// error names is a real cycle of the graph through no well-formed loop edge. The fork plan of every checkpoint of each
// accepted run is replayed: no loop's deciding node runs more often than planned (exactly that often in the worst case).
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { EchoModelProvider, ProviderRegistry } from "./models.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { AgentWorkflowRunner, validateAgentWorkflow, type AgentWorkflow, type AgentWorkflowEdge, type AgentWorkflowRunOutput } from "./workflow.js";
import { planWorkflowFork } from "./workflow-fork.js";
import { isWellFormedLoop, workflowLoopCeiling } from "./workflow-loop-graph.js";

type Rng = () => number;
const lcg = (seed: number): Rng => () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = <T>(rnd: Rng, items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!;
const until = { path: "output.content.stop", equals: true };

type BackKind = "loop" | "no-until" | "no-max" | "plain" | "forward-loop";

function generate(round: number): { workflow: AgentWorkflow; kinds: BackKind[] } {
  const rnd = lcg(1_000 + round * 7_919);
  const n = 3 + Math.floor(rnd() * 6);
  const ids = Array.from({ length: n }, (_, i) => `n${i}`);
  const edges: AgentWorkflowEdge[] = [{ id: "start", source: "in", target: "n0" }];
  for (let j = 1; j < n; j += 1) {
    const parents = new Set([Math.floor(rnd() * j)]);
    if (rnd() < 0.4) parents.add(Math.floor(rnd() * j));
    for (const p of parents) {
      const conditional = rnd() < 0.2;
      edges.push({ id: `e${p}-${j}`, source: `n${p}`, target: `n${j}`, ...(conditional ? { kind: "branch" as const, condition: { path: "output.content.stop", equals: rnd() < 0.5 } } : {}) });
    }
  }
  edges.push({ id: "finish", source: ids.at(-1)!, target: "out", kind: "fallback" });
  const kinds: BackKind[] = [];
  const backs = Math.floor(rnd() * 4);
  for (let k = 0; k < backs; k += 1) {
    const kind = pick<BackKind>(rnd, ["loop", "loop", "loop", "loop", "no-until", "no-max", "plain", "plain", "forward-loop"]);
    const a = Math.floor(rnd() * n);
    const b = Math.floor(rnd() * n);
    const [source, target] = kind === "forward-loop" ? [Math.min(a, b), Math.max(a, b) === Math.min(a, b) ? Math.min(n - 1, a + 1) : Math.max(a, b)] : [Math.max(a, b), Math.min(a, b)];
    if (kind === "forward-loop" && source === target) continue;
    const maxPasses = 1 + Math.floor(rnd() * 4);
    const loop = kind === "loop" || kind === "forward-loop" ? { until, maxPasses } : kind === "no-until" ? { maxPasses } : kind === "no-max" ? { until } : undefined;
    edges.push({ id: `back${k}`, source: `n${source}`, target: `n${target}`, ...(loop === undefined ? {} : { loop: loop as NonNullable<AgentWorkflowEdge["loop"]> }) });
    kinds.push(kind);
  }
  const workflow: AgentWorkflow = {
    id: `g${round}`, name: `g${round}`, entryNodeIds: ["in"], outputNodeId: "out",
    nodes: [{ id: "in", kind: "input" }, ...ids.map((id) => ({ id, kind: "tool" as const, config: { tool: "step", arguments: { id } } })), { id: "out", kind: "output" }],
    edges
  };
  return { workflow, kinds };
}

/** A cycle of `edges` (Kahn's algorithm leaves nodes on or behind one), independent of the validator. */
function hasCycle(nodes: readonly string[], edges: readonly AgentWorkflowEdge[]): boolean {
  const indegree = new Map(nodes.map((id) => [id, 0]));
  for (const edge of edges) indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1);
  const queue = nodes.filter((id) => indegree.get(id) === 0);
  let seen = 0;
  while (queue.length > 0) {
    const id = queue.shift()!;
    seen += 1;
    for (const edge of edges.filter((item) => item.source === id)) {
      indegree.set(edge.target, indegree.get(edge.target)! - 1);
      if (indegree.get(edge.target) === 0) queue.push(edge.target);
    }
  }
  return seen < nodes.length;
}

function reaches(edges: readonly AgentWorkflowEdge[], from: string, to: string): boolean {
  const seen = new Set<string>();
  const queue = edges.filter((edge) => edge.source === from).map((edge) => edge.target);
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (id === to) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...edges.filter((edge) => edge.source === id).map((edge) => edge.target));
  }
  return false;
}

/** Checks that every step of `path` is one of the `allowed` edges. */
function expectPath(path: readonly string[], allowed: readonly AgentWorkflowEdge[], label: string): void {
  for (let i = 0; i + 1 < path.length; i += 1) {
    expect(allowed.some((edge) => edge.source === path[i] && edge.target === path[i + 1]), `${label}: ${path[i]} → ${path[i + 1]}`).toBe(true);
  }
}

/** Checks that `path` (a → b → … → a) is a cycle over `allowed` edges. */
function expectCycle(path: readonly string[], allowed: readonly AgentWorkflowEdge[], label: string): void {
  expect(path.length, label).toBeGreaterThanOrEqual(2);
  expect(path[0], label).toBe(path.at(-1));
  expectPath(path, allowed, label);
}

function stepRunner(stopChance: number, seed: number) {
  const rnd = lcg(seed);
  const calls: string[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new EchoModelProvider()),
    tools: new ToolRegistry().register(defineTool({
      name: "step", description: "Record the call.", inputSchema: { type: "object", properties: { id: { type: "string" } } },
      execute(input) { calls.push(String(input.id)); return { id: String(input.id), stop: rnd() < stopChance }; }
    }))
  });
  return { calls, runner: new AgentWorkflowRunner({ runtime, maxSupersteps: 10_000 }) };
}

/**
 * Replays every checkpoint of `run` from its fork plan: a loop's deciding node never runs more often than the plan's
 * `remainingPasses`, and exactly that often when no exit condition holds and no edge is a branch. Every node the
 * replay runs is in the plan's `willRun`. Returns how many loop counts it checked. (Deeper nests and forks:
 * workflow-loop-fork.property.test.ts.)
 */
async function checkForkPlans(workflow: AgentWorkflow, run: AgentWorkflowRunOutput, stopChance: number, round: number, label: string): Promise<number> {
  const source = { workflow, input: { input: "go" }, steps: run.steps, checkpoints: run.checkpoints };
  const exact = stopChance === 0 && workflow.edges.every((edge) => edge.condition === undefined);
  let checked = 0;
  for (const checkpoint of run.checkpoints.filter((item) => item.phase !== "finished")) {
    const plan = planWorkflowFork({ source, workflow, checkpointId: checkpoint.id });
    const again = stepRunner(stopChance, round + 500 + checkpoint.superstep);
    const resumed = await again.runner.resume(workflow, plan.input, { checkpoint: plan.checkpoint, previousSteps: plan.previousSteps, previousCheckpoints: plan.previousCheckpoints });
    expect(resumed.status, label).toBe("succeeded");
    for (const id of new Set(again.calls)) expect(plan.willRun, `${label} step ${checkpoint.superstep + 1}: ${id} ran`).toContain(id);
    for (const item of plan.loops!) {
      const count = again.calls.filter((id) => id === item.source).length;
      const what = `${label} replay at step ${checkpoint.superstep + 1}: loop ${item.edgeId} ran ${count}, plan: ${item.message}`;
      if (exact) expect(count, what).toBe(item.remainingPasses);
      else expect(count, what).toBeLessThanOrEqual(item.remainingPasses);
      checked += 1;
    }
  }
  return checked;
}

describe("property: generated graphs with loops", () => {
  it("accepted graphs stop within their ceiling; rejected graphs name a real unbounded cycle", async () => {
    const seen = { accepted: 0, rejected: 0, namedCycles: 0, loopsTaken: 0, atCeiling: 0, plannedLoops: 0 };
    for (let round = 0; round < 300; round += 1) {
      const { workflow } = generate(round);
      const label = `round ${round}: ${JSON.stringify(workflow.edges)}`;
      const nodeIds = workflow.nodes.map((node) => node.id);
      const bounded = workflow.edges.filter((edge) => isWellFormedLoop(edge.loop));
      const unboundedCycle = hasCycle(nodeIds, workflow.edges.filter((edge) => !bounded.includes(edge)));
      const errors = validateAgentWorkflow(workflow).filter((issue) => issue.severity === "error");
      if (errors.length === 0) {
        seen.accepted += 1;
        expect(unboundedCycle, label).toBe(false);
        const ceiling = workflowLoopCeiling(workflow);
        // Every exit condition fails (the adversary) or holds at random: either way the run ends by itself.
        for (const stopChance of [0, 0.35]) {
          const { calls, runner } = stepRunner(stopChance, round);
          const run = await runner.run(workflow, { input: "go" });
          expect(run.status, label).toBe("succeeded");
          expect(run.stopReason?.kind ?? "finished", label).toBe("finished");
          for (const id of nodeIds) expect(run.steps.filter((step) => step.nodeId === id).length, `${label} ${id}`).toBeLessThanOrEqual(ceiling.nodeRuns[id]!);
          expect(run.steps.length, label).toBeLessThanOrEqual(ceiling.maxStepRuns);
          expect(calls.length, label).toBe(run.steps.filter((step) => step.kind === "tool").length);
          const taken = run.steps.filter((step) => (step.loopPasses ?? []).some((item) => item.pass > 1)).length;
          seen.loopsTaken += taken;
          if (stopChance === 0 && ceiling.loops.length > 0 && run.steps.length === ceiling.maxStepRuns) seen.atCeiling += 1;
          if (ceiling.loops.length > 0) seen.plannedLoops += await checkForkPlans(workflow, run, stopChance, round, label);
        }
        continue;
      }
      seen.rejected += 1;
      const plain = workflow.edges.filter((edge) => edge.loop === undefined);
      const named: string[][] = [];
      for (const error of errors) {
        const legacy = /^Workflow graph must be acyclic; cycle includes "(.+)"\.$/.exec(error.message);
        if (legacy !== null) {
          expect(workflow.edges.some((edge) => edge.loop !== undefined), label).toBe(false);
          expect(reaches(workflow.edges, legacy[1]!, legacy[1]!), label).toBe(true);
          named.push([legacy[1]!]);
          continue;
        }
        const forward = /the cycle (.+) has no loop edge/.exec(error.message);
        if (forward !== null) {
          const path = forward[1]!.split(" → ");
          expectCycle(path, plain, label);
          named.push(path);
          continue;
        }
        const closes = /^Loop edge "(.+?)" closes the cycle (.+) but/.exec(error.message);
        if (closes !== null) {
          const path = closes[2]!.split(" → ");
          const edge = workflow.edges.find((item) => item.id === closes[1])!;
          expect(isWellFormedLoop(edge.loop), label).toBe(false);
          expect([path.at(-2), path.at(-1)], label).toEqual([edge.source, edge.target]);
          // target → … → source over plain edges, then the loop edge back to target.
          expectPath(path.slice(0, -1), plain, label);
          expect(path[0], label).toBe(edge.target);
          named.push(path);
        }
      }
      seen.namedCycles += named.length;
      if (unboundedCycle) expect(named.length, `${label}: ${errors.map((error) => error.message).join(" | ")}`).toBeGreaterThan(0);
    }
    // The generator reached every case this property is about.
    expect(seen.accepted).toBeGreaterThan(100);
    expect(seen.rejected).toBeGreaterThan(50);
    expect(seen.namedCycles).toBeGreaterThan(30);
    expect(seen.loopsTaken).toBeGreaterThan(100);
    expect(seen.atCeiling).toBeGreaterThan(10);
    expect(seen.plannedLoops).toBeGreaterThan(400);
  }, 180_000);
});
