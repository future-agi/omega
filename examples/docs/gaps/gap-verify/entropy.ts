// Components "Verification": split a node only while its outcome is uncertain. Three samples of
// each node's answer are compared; their disagreement, as a normalized entropy, decides whether a
// node may decompose, in place of a fixed depth limit.
import {
  entropyFromOutcomes,
  entropyShouldDecompose,
  runVerifiedTaskTree,
  type TaskNode
} from "@omega/core";

/** Three independent estimates per goal, as three workers might return them. */
export const SAMPLES: Record<string, number[]> = {
  "Estimate the Q3 cloud bill": [1200, 1450, 1200],
  "Compute spend for Q3": [900, 900, 900],
  "Storage spend for Q3": [300, 300, 300]
};

/** What the provider invoiced: the check a composed total must match. */
export const INVOICED = 1200;

export async function main() {
  const samples = (node: TaskNode) => SAMPLES[node.goal] ?? [];
  const entropy = (node: TaskNode) => entropyFromOutcomes(samples(node)); // (1)
  const lines: string[] = [];
  const tree = await runVerifiedTaskTree("Estimate the Q3 cloud bill", {
    solve: async (node) => ({ output: samples(node)[0] ?? null }),
    certify: async (node) => node.childIds.length > 0
      ? { // (2)
          verdict: node.output === INVOICED ? "pass" : "fail",
          evidence: `parts add up to ${node.output}, invoiced ${INVOICED}`,
          certificateKind: "execute"
        }
      : {
          verdict: entropy(node) === 0 ? "pass" : "insufficient",
          evidence: `entropy ${entropy(node).toFixed(2)}`,
          certificateKind: "execute"
        },
    decompose: async () => ({
      subgoals: [{ goal: "Compute spend for Q3" }, { goal: "Storage spend for Q3" }]
    }),
    compose: (_parent, children) => children.reduce((sum, child) => sum + Number(child.output), 0),
    depthPolicy: (node) => // (3)
      entropyShouldDecompose({ depth: node.depth, entropy: entropy(node) })
  });
  for (const node of tree.nodes) {
    lines.push(`${node.goal.padEnd(27)} ${node.status.padEnd(10)} output ${node.output}, ` +
      `entropy ${entropy(node).toFixed(2)}, may split ${entropyShouldDecompose({
        depth: node.depth, entropy: entropy(node) })}`);
  }
  for (const line of lines) console.log(line);
  return { tree, lines };
}

if (process.argv[1] === import.meta.filename) await main();
