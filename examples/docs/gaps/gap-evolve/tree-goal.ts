// Production "Evolution and self-improvement", a goal on a verified tree: each goal is solved on a
// task tree whose nodes advance only on an executed check, then the root's answer is graded
// against a held-out reference the solver never sees. Two goals run as a portfolio.
import {
  normalizedExactMatchScorer,
  runRsiGoal,
  runRsiPortfolio,
  type PortfolioGoal,
  type TaskNode
} from "@omega/core";

type Line = { qty: number; price: number };

function invoiceGoal(id: string, lines: Line[], gold: string): PortfolioGoal {
  const total = lines.reduce((sum, l) => sum + l.qty * l.price, 0);
  const lineOf = (node: TaskNode) => lines[Number(node.goal.split(" ")[1]) - 1]!;
  return {
    id,
    goal: `total of invoice ${id}`,
    solve: async (node) => ({ // (1)
      output: node.depth === 0 ? Math.round(total) : lineOf(node).qty * lineOf(node).price
    }),
    certify: async (node) => { // (2)
      const want = node.depth === 0 ? total : lineOf(node).qty * lineOf(node).price;
      const pass = node.output === want;
      const evidence = pass ? "recomputed" : `got ${node.output}, recomputed ${want}`;
      return { verdict: pass ? "pass" : "fail", certificateKind: "execute", evidence };
    },
    decompose: async () => ({ subgoals: lines.map((_, i) => ({ goal: `line ${i + 1}` })) }), // (3)
    compose: (_root, children) => children.reduce((sum, c) => sum + Number(c.output), 0),
    heldOut: { // (4)
      source: () => ({ kind: "answer", gold }),
      scorer: normalizedExactMatchScorer(),
      answerOf: (root) => Number(root.output).toFixed(2)
    }
  };
}

export async function main() {
  const lines = [{ qty: 2, price: 12.5 }, { qty: 1, price: 15 }, { qty: 3, price: 1.5 }];
  const one = await runRsiGoal(invoiceGoal("A", lines, "44.50"));
  const { attempts, childIds } = one.root;
  console.log(`A: root failed its check ${attempts} times, split into ${childIds.length} lines`);
  console.log(`A: tree verified ${one.verified}, held-out ${one.heldOutProven}`);

  const portfolio = await runRsiPortfolio([ // (5)
    invoiceGoal("A", lines, "44.50"),
    invoiceGoal("B", lines, "49.50")
  ], 2);
  for (const { id, result } of portfolio) {
    const graded = `held-out ${result.heldOutProven}: ${result.heldOutEvidence}`;
    console.log(`${id}: verified ${result.verified}, ${graded}`);
  }
  return { one, portfolio };
}

if (process.argv[1] === import.meta.filename) await main();
