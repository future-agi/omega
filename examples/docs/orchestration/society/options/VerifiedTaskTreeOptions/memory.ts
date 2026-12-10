// VerifiedTaskTreeOptions: memory and contextOf. A verified total is saved and reused by the next
// run with the same goal, after certify checks it again. Without contextOf the saved result is keyed
// on the goal text alone, so a different basket under the same goal recalls the old total, which
// fails the check and is solved again.
import {
  InMemoryVerifiedTreeMemory,
  runVerifiedTaskTree,
  type VerifiedTaskTreeOptions
} from "@omega/core";

async function price(basket: number[], options: Partial<VerifiedTaskTreeOptions>) {
  let solved = 0;
  const expected = basket.reduce((sum, value) => sum + value, 0);
  const result = await runVerifiedTaskTree("Total the basket", {
    solve: async () => { solved += 1; return { output: expected }; },
    certify: async (node) => ({
      verdict: node.output === expected ? "pass" : "fail",
      evidence: `recomputed ${expected}`,
      certificateKind: "execute"
    }),
    decompose: async () => ({ subgoals: [] }),
    ...options
  });
  return { total: result.root.output, recalled: result.root.recalled === true, solveCalls: solved };
}

export async function main() {
  const byGoal = new InMemoryVerifiedTreeMemory(); // (1)
  const monday = await price([2, 3], { memory: byGoal });
  const tuesday = await price([4, 4], { memory: byGoal }); // (2)

  let basket = [2, 3];
  const byInputs = new InMemoryVerifiedTreeMemory();
  const keyed = { memory: byInputs, contextOf: () => basket }; // (3)
  const first = await price(basket, keyed);
  const again = await price(basket, keyed);
  basket = [4, 4];
  const changed = await price(basket, keyed);

  return {
    goalOnly: { monday, tuesday },
    withContext: { first, again, changed },
    saved: byInputs.snapshot().verified.length
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
