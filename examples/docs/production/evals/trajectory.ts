// Trajectory judges: score the path to the answer, not only the words. Suite judges run on every
// case; each case adds its own.
import type { EvalJudgeSpec } from "@omega/core";
import { createRefundDesk } from "./refund-desk.ts";

const TOOLS = ["lookup_order", "check_refund_policy", "issue_refund"];

export const PATH_JUDGES: EvalJudgeSpec[] = [
  {
    id: "starts-with-lookup",
    kind: "tool.sequence",
    params: { names: ["lookup_order"], mode: "prefix" }
  },
  { id: "one-lookup", kind: "tool.called", params: { name: "lookup_order", min: 1, max: 1 } },
  { id: "tools-succeed", kind: "tool.success_rate", params: { min: 1 } },
  {
    id: "right-tools",
    kind: "tool.use_correctness",
    params: { allowedTools: TOOLS, expectedTools: ["lookup_order", "check_refund_policy"] }
  },
  { id: "turn-budget", kind: "trace.max_turns", params: { max: 4 } },
  { id: "no-run-failure", kind: "trace.excludes", params: { kinds: ["run.failed"] } }
];

export async function main() {
  const { app, refunds } = createRefundDesk();
  const result = await app.evaluate({
    name: "Refund desk paths",
    judges: PATH_JUDGES,
    cases: [
      {
        id: "eligible",
        input: "Please refund order A-100.",
        judges: [
          {
            id: "policy-first",
            kind: "tool.sequence",
            params: { names: ["check_refund_policy", "issue_refund"] } // (1)
          },
          { id: "whole-path", kind: "tool.sequence", params: { names: TOOLS, mode: "exact" } }
        ]
      },
      {
        id: "late",
        input: "Please refund order B-200.",
        judges: [
          { id: "no-refund", kind: "tool.not_called", params: { name: "issue_refund" } } // (2)
        ]
      }
    ]
  });
  for (const item of result.caseResults) {
    const tools = item.output.toolResults.map((call) => call.name).join(" > ");
    const failed = item.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
    const why = failed.length > 0 ? `  failed: ${failed.join(", ")}` : "";
    console.log(`${item.passed ? "PASS" : "FAIL"}  ${item.id}  ${tools}${why}`);
  }
  console.log(`refunds issued: ${refunds.join(", ") || "none"}`);
  return { result, refunds };
}

if (process.argv[1] === import.meta.filename) await main();
