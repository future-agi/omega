// LearningPolicy: `promoteAfter`. In automatic mode a lesson is promoted once it has been captured
// that many times: one run promotes under 1, and only approves (no memory yet) under 10.
import { validateAgentSpec, type LearningPolicy } from "@omega/core";
import { describe, runWithPolicy } from "./run-with-policy.ts";

export const POLICIES: Record<string, LearningPolicy> = {
  "automatic, promoteAfter 1": { mode: "automatic", promoteAfter: 1 },
  "automatic, promoteAfter 10": { mode: "automatic", promoteAfter: 10 }
};

export async function main() {
  const lines: string[] = [];
  for (const [label, policy] of Object.entries(POLICIES)) {
    lines.push(describe(label, await runWithPolicy(policy)));
  }
  const check = validateAgentSpec({
    id: "support-bot",
    name: "Support bot",
    instructions: "Answer.",
    model: "openai:gpt-4o-mini",
    learning: { mode: "candidate", promoteAfter: 0 } // (1)
  });
  const issues = check.issues.map((issue) => `${issue.path} ${issue.message}`);
  lines.push(`promoteAfter 0 in a spec file: ${issues.join("; ")}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
