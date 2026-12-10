// How-to "Verify a task tree": a model's answer is accepted only when a check you run passes. When
// the estimate keeps failing, the tree splits the order into lines, verifies each line, and then
// verifies the total they add up to. A reviewer refuses any verdict no executed check backs.
import {
  ORGAN_HOOK_CONTRACT_VERSION,
  createTaskLifecycleRunner,
  runAgent,
  runVerifiedTaskTree,
  type ChildComposer,
  type NodeCertifier,
  type NodeDecomposer,
  type NodeSolver,
  type OrganHook
} from "@omega/core";

export const CATALOG_USD: Record<string, number> = { widget: 12.5, gadget: 7.25, gizmo: 40 };
export const ORDER = [
  { sku: "widget", qty: 3 },
  { sku: "gadget", qty: 4 },
  { sku: "gizmo", qty: 1 }
];
export const GOAL = "Total in USD of order PO-7: 3 x widget, 4 x gadget, 1 x gizmo";
const lineOf = (goal: string) => /^(\d+) x (\w+)$/.exec(goal);
const cents = (usd: number) => Math.round(usd * 100) / 100;
const priceOf = (qty: string, sku: string) => cents(Number(qty) * CATALOG_USD[sku]!);

// Step 1: solve a node. A model estimates the whole order; code prices a single line.
const estimator = {
  name: "Estimator",
  instructions: "Answer with the order total in USD only, for example $12.34.",
  model: "openai:gpt-4o-mini"
};

export const solve: NodeSolver = async (node, { feedback }) => {
  const line = lineOf(node.goal);
  if (line) {
    return { output: priceOf(line[1]!, line[2]!), producer: { id: "pricer", lineage: ["sales"] } };
  }
  const ask = feedback ? `${node.goal}\nYour last answer was rejected: ${feedback}` : node.goal;
  const run = await runAgent(estimator, ask, { maxTurns: 1 }); // (1)
  const usd = Number(/\$(\d+(?:\.\d+)?)/.exec(String(run.content))?.[1]);
  return { output: usd, producer: { id: "estimator", lineage: ["sales"] } }; // (2)
};

// Step 2: certify a node by recomputing its answer.
export const certify: NodeCertifier = async (node) => {
  const line = lineOf(node.goal);
  const expected = line
    ? priceOf(line[1]!, line[2]!)
    : cents(ORDER.reduce((sum, { sku, qty }) => sum + qty * CATALOG_USD[sku]!, 0));
  return {
    verdict: node.output === expected ? "pass" : "fail",
    evidence: `recomputed ${expected.toFixed(2)}; got ${String(node.output)}`, // (1)
    certificateKind: "execute"
  };
};

// Step 3: split the order into lines, and add verified lines back up.
export const decompose: NodeDecomposer = async () => ({
  subgoals: ORDER.map(({ sku, qty }) => ({ goal: `${qty} x ${sku}` }))
});
export const compose: ChildComposer = (_parent, children) =>
  cents(children.reduce((sum, child) => sum + Number(child.output), 0));

// Step 4: a reviewer that allows only verdicts an executed check backs.
export const reviewer: OrganHook = {
  version: ORGAN_HOOK_CONTRACT_VERSION,
  id: "reviewer",
  mode: "gate", // (1)
  points: ["verdict"],
  producer: { id: "reviewer", lineage: ["audit"] }, // (2)
  budget: { timeoutMs: 30_000, maxInvocations: 50 }, // (3)
  invoke: ({ certificate }) => {
    const executed = certificate?.certificateKind === "execute";
    return {
      effects: [{
        kind: "gate",
        decision: executed ? "allow" : "deny",
        evidence: executed ? "backed by an executed check" : "no executed check behind this verdict"
      }]
    };
  }
};

// Step 5: run the tree.
export async function main() {
  const result = await runVerifiedTaskTree(GOAL, {
    solve,
    certify,
    decompose,
    compose,
    hooks: [reviewer],
    maxAttemptsPerNode: 2, // (1)
    maxDepth: 1,
    onEvent: (event) => {
      if (["certify", "decompose", "compose_certify", "verified", "abandon"].includes(event.kind)) {
        const label = event.goal === GOAL ? "PO-7" : event.goal;
        console.log(`${event.kind} ${label}${event.detail ? `: ${event.detail}` : ""}`);
      }
    }
  });
  console.log(`verified=${result.verified} total=${String(result.root.output)}`);
  return result;
}

// Variation: try the reviewer on one verdict, without a tree.
export async function reviewOnce(certificateKind: "execute" | "anchor") {
  const runner = createTaskLifecycleRunner({ runId: "review-check", hooks: [reviewer] });
  const node = {
    id: "n1", goal: GOAL, depth: 0, status: "solving", attempts: 1, childIds: []
  } as const;
  const verdict = await runner.invoke({
    point: "verdict",
    node,
    tree: { id: "t1", rootNodeId: "n1", nodes: [node] },
    certificate: { verdict: "pass", evidence: "looks right", certificateKind }
  });
  return verdict.allowed;
}

if (process.argv[1] === import.meta.filename) await main();
