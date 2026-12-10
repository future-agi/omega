// Keep an eval suite and its runs: save the suite as a version, record a baseline and a candidate
// run against it, and read the failing runs back from the file in a fresh registry.
import {
  FileEvalRegistry,
  agent,
  createOmega,
  createProviderFromModel,
  evalSuite,
  tool
} from "@omega/core";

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
const desk = (id: string, instructions: string) =>
  agent({ id, name: "Desk", instructions, model: "openai:gpt-4o-mini", tools: [lookupOrder] });
const baselineDesk = desk("desk-v1", "Answer questions about orders.");
const candidateDesk = desk("desk-v2", "Look the order up with lookup_order before you answer.");

export async function main(storePath: string) {
  const registry = new FileEvalRegistry(storePath); // (1)
  const suite = evalSuite({ // (2)
    name: "Order desk",
    judges: [{ id: "looked-up", kind: "tool.called", params: { name: "lookup_order" } }],
    cases: [
      { id: "shipped", input: "Where is order A-100?", expectedOutputContains: "shipped" },
      { id: "processing", input: "Where is order B-200?", expectedOutputContains: "processing" }
    ]
  });
  const suiteRecord = await registry.saveSuite({ suite, authorId: "qa", tags: ["orders"] }); // (3)

  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [baselineDesk, candidateDesk]
  });
  const arms = { baseline: baselineDesk, candidate: candidateDesk };
  for (const [label, { spec }] of Object.entries(arms)) {
    const result = await app.evaluate(suite, { agentId: spec.id });
    await registry.recordRun({ suite, suiteRecord, agent: spec, result, label }); // (4)
  }

  const reopened = new FileEvalRegistry(storePath); // (5)
  const runs = await reopened.listRuns({ suiteRecordId: suiteRecord.id });
  const failing = await reopened.listRuns({ suiteId: "order-desk", passed: false }); // (6)
  console.log(`suite ${suiteRecord.suiteId} v${suiteRecord.version}: ${suiteRecord.id}`);
  for (const run of [...runs].sort((a, b) => String(a.label).localeCompare(String(b.label)))) {
    const cases = `${run.passedCases}/${run.passedCases + run.failedCases} cases`;
    console.log(`${run.label}: ${run.agentId}, ${cases}, ${run.passed ? "passed" : "failed"}`);
  }
  console.log(`failing runs: ${failing.map((run) => run.label).join(", ")}`);
  return { suiteRecord, runs, failing };
}
