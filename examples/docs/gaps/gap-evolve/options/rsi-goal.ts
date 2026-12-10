// Options of runRsiGoal and runRsiPortfolio: when a node may split, when the held-out grade runs,
// and how many goals and nodes run at once. The root's own answer is always wrong; its parts are
// right, so the goal verifies only by splitting.
import {
  normalizedExactMatchScorer,
  runRsiGoal,
  runRsiPortfolio,
  type RunRsiGoalOptions,
  type TaskNode
} from "@omega/core";

const PARTS = [25, 15, 4.5];
const want = (node: TaskNode) => (node.depth === 0 ? 44.5 : PARTS[Number(node.goal.slice(5))]);
const base: RunRsiGoalOptions = {
  goal: "invoice total",
  solve: async (node) => ({ output: node.depth === 0 ? 45 : want(node)! }),
  certify: async (node) => {
    const pass = node.output === want(node);
    return { verdict: pass ? "pass" : "fail", evidence: "recomputed", certificateKind: "execute" };
  },
  decompose: async () => ({ subgoals: PARTS.map((_, i) => ({ goal: `line ${i}` })) }),
  compose: (_root, children) => children.reduce((sum, c) => sum + Number(c.output), 0)
};
const graded = {
  source: () => ({ kind: "answer" as const, gold: "44.50" }),
  scorer: normalizedExactMatchScorer(),
  answerOf: (root: TaskNode) => Number(root.output).toFixed(2)
};

export async function main() {
  const cases: Record<string, Partial<RunRsiGoalOptions>> = {
    "no heldOut": {}, // (1)
    "heldOut": { heldOut: graded },
    "entropyThreshold 0.9": { heldOut: graded, depthPolicyOptions: { entropyThreshold: 0.9 } },
    "entropyOf always 0": { heldOut: graded, entropyOf: () => 0 },
    "maxDepthBound 0": { heldOut: graded, depthPolicyOptions: { maxDepthBound: 0 } }
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    const r = await runRsiGoal({ ...base, ...options });
    const heldOut = r.heldOutProven ?? "not run";
    const verified = String(r.verified).padEnd(5);
    const nodes = r.nodes.length;
    lines.push(`${label.padEnd(22)} verified ${verified} nodes ${nodes}  held-out ${heldOut}`);
  }

  let running = 0;
  let peak = 0;
  const tracked: RunRsiGoalOptions = { // (2)
    ...base,
    solve: async (node, ctx) => {
      peak = Math.max(peak, ++running);
      await new Promise((resolve) => setImmediate(resolve));
      running -= 1;
      return base.solve(node, ctx);
    }
  };
  for (const [limit, concurrency] of [[1, 4], [3, 4], [3, 1]] as const) {
    peak = 0;
    const goals = ["a", "b", "c"].map((id) => ({ ...tracked, id, goal: id, concurrency }));
    const results = await runRsiPortfolio(goals, limit);
    const order = results.map((r) => r.id).join("");
    const setting = `portfolio limit ${limit}, concurrency ${concurrency}`;
    lines.push(`${setting}: order ${order}, peak ${peak}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
