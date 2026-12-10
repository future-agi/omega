// The order desk eval with no key and no recorded replies: a scripted model plays the model, and
// the example runs from any checkout or install.
import { agent, createOmega, tool } from "@omega/core";
import { lastToolOutputs, scriptedModel } from "@omega/core/testing";

export async function main() {
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Look up an order's status by its id.",
    inputSchema: { orderId: "string" },
    annotations: { readOnly: true },
    execute: ({ orderId }: { orderId: string }) => ({ orderId, status: orderId === "A-100" ? "shipped" : "processing" })
  });
  const model = scriptedModel({
    id: "openai:gpt-4o-mini", // the id the agent's `model` names
    turns: [
      { toolCalls: [{ id: "c1", name: "lookup_order", arguments: { orderId: "A-100" } }] },
      (request) => `Order A-100 is ${lastToolOutputs(request)[0]!.output.status}.`,
      "Order B-200 is processing." // answers without calling the tool
    ]
  });
  const app = createOmega({
    providers: [model],
    agents: [agent({ name: "Order desk", instructions: "Look the order up first.", model: model.id, tools: [lookupOrder] })]
  });
  const result = await app.evaluate({
    name: "Order desk",
    judges: [{ id: "looked-up", kind: "tool.called", params: { name: "lookup_order" } }],
    cases: [
      { id: "shipped", input: "Where is order A-100?", expectedOutputContains: "shipped" },
      { id: "processing", input: "Where is order B-200?", expectedOutputContains: "processing" }
    ]
  });
  for (const item of result.caseResults) {
    console.log(`${item.passed ? "PASS" : "FAIL"}  ${item.id}  score ${item.score.toFixed(2)}`);
  }
  console.log(`${result.id}: ${result.passedCases}/${result.caseResults.length} cases passed`);
  return { result, model };
}

if (process.argv[1] === import.meta.filename) await main();
