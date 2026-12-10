// RegressionSuiteFromEvalOptions: turn an eval result into a suite you check in and run again.
// The echo model answers "Echo: <input>", so two of the three cases below fail.
import { agent, createOmega, createRegressionSuiteFromEvalResult, echoModel } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [echoModel()],
    agents: [agent({ name: "Echo desk", instructions: "Repeat the request.", model: "echo" })]
  });
  const result = await app.evaluate({
    name: "Order desk",
    cases: [
      { id: "names-order", input: "Where is order A-100?", expectedOutputContains: "A-100" },
      { id: "says-shipped", input: "Where is order B-200?", expectedOutputContains: "shipped" },
      { id: "says-eta", input: "When does C-300 arrive?", expectedOutputContains: "Tuesday" }
    ]
  });

  const failures = createRegressionSuiteFromEvalResult(result); // (1)
  const baseline = createRegressionSuiteFromEvalResult(result, {
    mode: "all", // (2)
    maxCases: 2, // (3)
    id: "order-desk-baseline",
    name: "Order desk baseline",
    description: "Pinned from the 2.1 release run.",
    metadata: { pinnedBy: "ci" } // (4)
  });
  const rerun = await app.evaluate(failures); // (5)

  const clean = await app.evaluate({
    name: "Clean",
    cases: [{ input: "A-100", expectedOutputContains: "A-100" }]
  });
  let nothingFailed = "";
  try {
    createRegressionSuiteFromEvalResult(clean); // (6)
  } catch (error) {
    nothingFailed = (error as Error).message;
  }
  return { failures, baseline, rerun, nothingFailed };
}

if (process.argv[1] === import.meta.filename) await main();
