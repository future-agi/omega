// Production "Public benchmark suites", what `omega gaia run` does: each task's question goes to a
// solver, and each answer is graded against a gold answer the solver never sees. Here the solver is
// one model through runAgent; the command tries a chain of models in order.
import { normalizedExactMatchScorer, runAgent, runHeldOutEval } from "@omega/core";

const TASKS = [ // (1)
  { id: "t1", level: 1, question: "What is the capital of Australia?", gold: "Canberra" },
  { id: "t2", level: 1, question: "How many sides does a hexagon have?", gold: "6" },
  { id: "t3", level: 2, question: "Which element has the symbol W?", gold: "Tungsten" }
];

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const solver = { name: "Solver", instructions: "Answer with only the final answer.", model };
  const summary = await runHeldOutEval({
    tasks: TASKS,
    solve: async (question) => { // (2)
      const reply = await runAgent(solver, question);
      return { answer: String(reply.content) };
    },
    scorer: normalizedExactMatchScorer(), // (3)
    sourceOf: (task) => () => ({ kind: "answer", gold: task.gold }),
    onResult: (r) => console.log(`${r.proven ? "PASS" : "FAIL"} ${r.id}: ${r.evidence}`)
  });
  console.log(`held-out pass rate: ${summary.passed}/${summary.total}; ` +
    `level 1 ${summary.byLevel["1"]!.passed}/${summary.byLevel["1"]!.total}`);
  return summary;
}

if (process.argv[1] === import.meta.filename) await main();
