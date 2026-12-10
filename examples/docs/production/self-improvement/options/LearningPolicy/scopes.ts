// LearningPolicy: `scopes`. Items take the first scope listed. A promotion accepts only `agent` and
// `global`: any other scope in automatic mode fails the run when the engine tries to promote.
import type { LearningPolicy } from "@omega/core";
import { describe, runWithPolicy } from "./run-with-policy.ts";

export const POLICIES: Record<string, LearningPolicy> = {
  "automatic, default (agent)": { mode: "automatic" },
  "automatic, [global]": { mode: "automatic", scopes: ["global"] },
  "candidate, [user]": { mode: "candidate", scopes: ["user"] } // (1)
};

export async function main() {
  const lines: string[] = [];
  for (const [label, policy] of Object.entries(POLICIES)) {
    lines.push(describe(label, await runWithPolicy(policy)));
  }
  try {
    await runWithPolicy({ mode: "automatic", scopes: ["user"] }); // (2)
  } catch (error) {
    lines.push(`automatic, [user]           ${(error as Error).message.slice(0, 44)}...`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
