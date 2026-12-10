// LearningPolicy: `minConfidence`. A tool success is captured at confidence 0.62 and a failure at
// 0.72; signals below the floor are dropped.
import type { LearningPolicy } from "@omega/core";
import { describe, runWithPolicy } from "./run-with-policy.ts";

export const POLICIES: Record<string, LearningPolicy> = {
  "default (0.55)": { mode: "candidate" },
  "0.7": { mode: "candidate", minConfidence: 0.7 }, // (1)
  "0.8": { mode: "candidate", minConfidence: 0.8 }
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
