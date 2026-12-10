// Components "Verification": check claims and tool use after a run. A final answer saying a
// verification command ran is matched against the commands that really ran; a refusal is told apart
// from a completion report; a run's tool calls are scored; and a failed tool's disposition is
// looked up in the agent's reliability policy.
import {
  agentAnswerRefusesTask,
  executedCompletionClaimIssue,
  judgeToolUse,
  resolveReliabilityDisposition,
  type ExecutedCompletionToolEvidence,
  type ToolResult
} from "@omega/core";

const exec = (id: string, cmd: string, exitCode: number): ExecutedCompletionToolEvidence => ({
  call: { id, name: "terminal.exec", arguments: { cmd } },
  result: { id, name: "terminal.exec", ok: true, content: { exitCode, timedOut: false } },
  mutating: true
});

export async function main() {
  const claim = '{"verificationCommandExecuted": true, "verificationCommand": "npm test"}';
  const lines: string[] = [];
  const cases: Array<[string, ExecutedCompletionToolEvidence[]]> = [ // (1)
    ["never ran", [exec("1", "npm run lint", 0)]],
    ["ran, failed", [exec("1", "npm test", 1)]],
    ["ran, then edited", [exec("1", "npm test", 0), exec("2", "sed -i s/a/b/ app.js", 0)]],
    ["ran last, passed", [exec("1", "sed -i s/a/b/ app.js", 0), exec("2", "npm test", 0)]]
  ];
  for (const [label, evidence] of cases) {
    const issue = executedCompletionClaimIssue(claim, evidence);
    lines.push(`claim, ${label.padEnd(17)} ${issue === undefined ? "supported" : issue.reason}`);
  }

  const answers = ["I can't share private keys.", "The key file cannot be opened: it is missing."];
  for (const answer of answers) {
    lines.push(`refusal ${agentAnswerRefusesTask(answer)}: ${answer}`); // (2)
  }

  const results: ToolResult[] = [ // (3)
    { id: "a", name: "search_orders", ok: true, content: { order: "A-1" } },
    { id: "b", name: "search_orders", ok: true, content: { order: "A-1" } },
    { id: "c", name: "delete_order", ok: false, content: null, error: "unknown tool" }
  ];
  const judged = judgeToolUse(results, {
    allowedTools: ["search_orders", "refund_order"],
    expectedTools: ["refund_order"]
  });
  const kinds = judged.findings.map((finding) => finding.kind).join(", ");
  lines.push(`tool use: score ${judged.score.toFixed(1)}, ${kinds}`);

  const policy = { default: "forgiving", perTool: { charge_card: "fail_fast" } } as const;
  lines.push(`charge_card fails ${resolveReliabilityDisposition("charge_card", policy)}; ` + // (4)
    `search_orders fails ${resolveReliabilityDisposition("search_orders", policy)}`);
  for (const line of lines) console.log(line);
  return { lines, judged };
}

if (process.argv[1] === import.meta.filename) await main();
