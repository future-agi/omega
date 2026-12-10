// LearningPolicy: `reviewRequiredFor`. A signal carrying one of these tags stays a candidate for a
// person to review, even in automatic mode.
import type { LearningPolicy } from "@omega/core";
import { describe, runWithPolicy } from "./run-with-policy.ts";

export const POLICIES: Record<string, LearningPolicy> = {
  "default [safety, procedure]": { mode: "automatic" }, // (1)
  "[failure]": { mode: "automatic", reviewRequiredFor: ["failure"] },
  "[tool]": { mode: "automatic", reviewRequiredFor: ["tool"] } // (2)
};

export async function main() {
  const lines: string[] = [];
  for (const [label, policy] of Object.entries(POLICIES)) {
    lines.push(describe(label, await runWithPolicy(policy)));
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
