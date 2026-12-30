// Ship to production, step 2: an eval suite that judges how the desk reaches each answer: which
// tools ran, in what order, in how many model calls, and whether a refund went out.
import { readFileSync } from "node:fs";
import { InMemoryTraceSink, parseEvalSuite, type EvalSuiteResult } from "@future-agi/omega-core";
import { createDesk } from "./desk.ts";

export function loadSuite(file = new URL("./desk.eval.json", import.meta.url)) {
  return parseEvalSuite(JSON.parse(readFileSync(file, "utf8"))); // (1)
}

export async function runEvals(suite = loadSuite()) {
  const app = createDesk({ trace: new InMemoryTraceSink() }); // (2)
  return app.evaluate(suite); // (3)
}

export function verdicts(result: EvalSuiteResult) {
  return result.caseResults.map((run) => {
    const failed = run.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
    const tools = run.output.toolResults.map((call) => call.name).join(" > ");
    const why = failed.length > 0 ? `  failed: ${failed.join(", ")}` : "";
    return `${run.passed ? "PASS" : "FAIL"}  ${run.id.padEnd(16)} ${tools}${why}`;
  });
}

export async function main() {
  const result = await runEvals();
  const cases = result.caseResults.length;
  console.log(`${result.passedCases}/${cases} cases passed, score ${result.score.toFixed(3)}`);
  for (const line of verdicts(result)) console.log(`  ${line}`);
  process.exitCode = result.passed ? 0 : 1; // (4)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
