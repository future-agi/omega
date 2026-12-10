// RegressionSuiteFromTraceOptions: pin a reviewed good run as a golden suite, then run a later
// version of the agent against it.
import { createRegressionSuiteFromTraceEvents } from "@omega/core";
import { createRefundDesk } from "../../refund-desk.ts";

export async function main() {
  const { app, refunds } = createRefundDesk();
  const reviewed = await app.evaluate({
    name: "Refund desk",
    cases: [{ id: "refund", input: "Please refund order A-100." }]
  });
  const good = reviewed.caseResults[0]!;

  const golden = createRegressionSuiteFromTraceEvents(good.traceEvents, {
    id: "refund-golden", // (1)
    input: good.input,
    caseId: "refund",
    expectedOutputContains: ["A-100", "refunded"] // (2)
  });
  const loose = createRegressionSuiteFromTraceEvents(good.traceEvents, {
    id: "refund-loose",
    input: good.input,
    name: "Refund desk, answer only",
    tags: ["smoke"],
    includeToolSequence: false, // (3)
    requireNoFailure: false,
    maxTurns: 6, // (4)
    expectedOutputExact: "Order A-100 is refunded.",
    metadata: { reviewedBy: "ada" }
  });

  const candidate = await app.evaluate(golden); // (5)
  const candidateLoose = await app.evaluate(loose);
  return { golden, loose, candidate, candidateLoose, refunds };
}

if (process.argv[1] === import.meta.filename) await main();
