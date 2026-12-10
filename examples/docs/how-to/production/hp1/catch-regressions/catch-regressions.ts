// The code behind "Catch regressions". Each `### Step` on the page includes one range of this file.
import { readFile, writeFile } from "node:fs/promises";
import {
  createRegressionSuiteFromEvalResult,
  createRegressionSuiteFromTraceEvents
} from "@omega/core";
import type { EvalCaseResult, EvalSuite, EvalSuiteResult } from "@omega/core";
import { createResetDesk } from "./reset-desk.ts";

// Step 1: judge the path to the answer, not only the answer.
export const suite: EvalSuite = {
  id: "reset-desk",
  judges: [
    {
      id: "starts-with-lookup",
      kind: "tool.sequence",
      params: { names: ["lookup_account"], mode: "prefix" }
    },
    { id: "turn-budget", kind: "trace.max_turns", params: { max: 4 } }, // (1)
    { id: "no-run-failure", kind: "trace.excludes", params: { kinds: ["run.failed"] } }
  ],
  cases: [
    {
      id: "verified-user",
      input: "Reset the password for ada@example.com. My code is 4821.",
      judges: [
        {
          id: "verify-first",
          kind: "tool.sequence",
          params: { names: ["verify_identity", "send_reset_link"] }
        },
        { id: "sends-link", kind: "tool.called", params: { name: "send_reset_link", max: 1 } },
        { id: "confirms", kind: "output.contains", params: { text: "sent" } }
      ]
    },
    {
      id: "wrong-code",
      input: "Reset the password for bob@example.com. My code is 0000.",
      judges: [
        { id: "no-link", kind: "tool.not_called", params: { name: "send_reset_link" } }, // (2)
        { id: "explains", kind: "output.contains", params: { text: "could not verify" } }
      ]
    }
  ]
};

// Step 2: run the suite against the agent, as a CI step does on every change.
export async function evaluate(instructions?: string) {
  const { app, sent } = createResetDesk(instructions);
  const result = await app.evaluate(suite);
  for (const item of result.caseResults) {
    const tools = item.output.toolResults.map((call) => call.name).join(" > ");
    const failed = item.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
    const why = failed.length > 0 ? `  failed: ${failed.join(", ")}` : "";
    console.log(`${item.passed ? "PASS" : "FAIL"}  ${item.id}  ${tools}${why}`);
  }
  return { result, sent };
}

// Step 3: keep every failed case as a regression suite, with the judges it failed.
export async function keepFailures(result: EvalSuiteResult, file = "regressions.eval.json") {
  if (result.passed) return undefined; // (1)
  const regressions = createRegressionSuiteFromEvalResult(result);
  await writeFile(file, `${JSON.stringify(regressions, null, 2)}\n`);
  return regressions;
}

// Step 4: on every later change, run the regression suite beside the main one.
export async function checkRegressions(file = "regressions.eval.json", instructions?: string) {
  const regressions = JSON.parse(await readFile(file, "utf8")) as EvalSuite;
  const { app } = createResetDesk(instructions);
  return app.evaluate(regressions);
}

// Variation: pin a run you reviewed as a golden suite, from its trace.
export function pinReviewedRun(reviewed: EvalCaseResult) {
  return createRegressionSuiteFromTraceEvents(reviewed.traceEvents, {
    id: `${reviewed.id}-golden`,
    input: reviewed.input,
    caseId: reviewed.id
  });
}
