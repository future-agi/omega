// Challenge 1 of the ship-to-production tutorial: a teammate shortens the desk's instructions and
// drops the refund policy. Run the suite against the change, and keep what it fails as a
// regression suite that CI runs from now on.
import { writeFile } from "node:fs/promises";
import {
  InMemoryTraceSink,
  agent,
  createOmega,
  createRegressionSuiteFromEvalResult
} from "@future-agi/omega-core";
import { refundLimit, supportDesk } from "../desk.ts";
import { loadSuite, verdicts } from "../evals.ts";
import { providerFromModel } from "../model.ts";

const desk = supportDesk();

export const candidate = agent({
  ...desk.spec,
  instructions: "Handle order questions. Look the order up first, then do what the customer asks.",
  tools: [...desk.tools]
});

export async function main(out?: string) {
  const app = createOmega({
    agents: [candidate],
    providers: [providerFromModel(candidate.spec.model)],
    approveTool: refundLimit,
    trace: new InMemoryTraceSink()
  });
  const result = await app.evaluate(loadSuite());
  for (const line of verdicts(result)) console.log(line);
  const regressions = createRegressionSuiteFromEvalResult(result, { mode: "failed" });
  if (out !== undefined) await writeFile(out, `${JSON.stringify(regressions, null, 2)}\n`);
  return { result, regressions };
}
