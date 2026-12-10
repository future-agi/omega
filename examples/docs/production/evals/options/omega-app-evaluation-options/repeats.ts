// OmegaAppEvaluationOptions.repeats and concurrency: run each case three times, two runs at a time, and
// read each case's pass rate and score spread. The stand-in model gets order B-200 wrong on its second try.
import { agent, createOmega, type ModelProvider } from "@omega/core";

export async function main() {
  const asked = new Map<string, number>();
  const flaky: ModelProvider = {
    id: "flaky",
    supports: ["text"],
    async generate(request) {
      const question = String(request.messages.at(-1)?.content ?? "");
      const times = (asked.get(question) ?? 0) + 1;
      asked.set(question, times);
      const order = question.includes("B-200") && times === 2 ? "an order" : question.slice(-6, -1);
      return { content: `${order} has shipped.` };
    }
  };
  const app = createOmega({
    providers: [flaky],
    agents: [agent({ name: "Desk", instructions: "Say where the order is.", model: "flaky" })]
  });
  const suite = {
    name: "Order status",
    cases: [
      { input: "Where is order A-100?", expectedOutputContains: "A-100" },
      { input: "Where is order B-200?", expectedOutputContains: "B-200" }
    ]
  };

  const result = await app.evaluate(suite, { repeats: 3, concurrency: 2 }); // (1)
  const lines = result.caseResults.map((caseResult) => {
    const { passedRuns, runs, meanScore, stddevScore } = caseResult.repeats!; // (2)
    return `${caseResult.id}: ${caseResult.passed ? "passed" : "failed"}, ${passedRuns}/${runs} runs passed, ` +
      `mean ${meanScore.toFixed(3)}, stddev ${stddevScore.toFixed(3)}`;
  });
  for (const line of lines) console.log(line);
  return { result, lines };
}

if (process.argv[1] === import.meta.filename) await main();
