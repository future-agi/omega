// The evals page's smallest example: an eval suite with two cases, run through an app. Each case is
// one fresh agent run, scored by the suite's judges and the case's own.
import { agent, createOmega, createProviderFromModel, tool } from "@omega/core";

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order's status by its id.",
    inputSchema: { orderId: "string" },
    annotations: { readOnly: true },
    execute: ({ orderId }: { orderId: string }) => ({
      orderId,
      status: orderId === "A-100" ? "shipped" : "processing"
    })
  });
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Order desk",
        instructions: "Look the order up with lookup_order before you answer.",
        model: "openai:gpt-4o-mini",
        tools: [lookupOrder]
      })
    ]
  });

  const result = await app.evaluate({
    name: "Order desk",
    judges: [
      { id: "looked-up", kind: "tool.called", params: { name: "lookup_order" } } // (1)
    ],
    cases: [
      { id: "shipped", input: "Where is order A-100?", expectedOutputContains: "shipped" }, // (2)
      { id: "processing", input: "Where is order B-200?", expectedOutputContains: "processing" }
    ]
  });

  for (const item of result.caseResults) {
    const failed = item.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
    const why = failed.length > 0 ? `  failed: ${failed.join(", ")}` : "";
    const verdict = item.passed ? "PASS" : "FAIL";
    console.log(`${verdict}  ${item.id}  score ${item.score.toFixed(2)}${why}`);
  }
  console.log(`${result.id}: ${result.passedCases}/${result.caseResults.length} cases passed`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
