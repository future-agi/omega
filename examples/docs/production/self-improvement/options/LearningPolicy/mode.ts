// LearningPolicy: `mode`. What a run captures from its tool results, and whether anything reaches
// memory without a person.
import type { LearningPolicy } from "@omega/core";
import { describe, runWithPolicy } from "./run-with-policy.ts";

export const POLICIES: Record<string, LearningPolicy | undefined> = {
  "unset (candidate)": undefined, // (1)
  "off": { mode: "off" },
  "supervised": { mode: "supervised" }, // (2)
  "automatic": { mode: "automatic" } // (3)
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
