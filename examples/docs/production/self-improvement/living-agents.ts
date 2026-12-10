// The command behind the living-agents output block: deploys an agent, records three graded runs and
// prints its history, with the built CLI in a new empty directory (state goes to .omega/ there).
//   node --import tsx examples/docs/production/self-improvement/living-agents.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { omega } from "./cli.ts";

export const COMMANDS: readonly (readonly string[])[] = [
  ["deploy", "--agent", "support-bot", "--tenant", "acme", "--spec", "Answer order questions."],
  ["record", "--agent", "support-bot", "--tenant", "acme", "--input", "Where is A-1?", "--outcome", "success", "--score", "1"],
  ["record", "--agent", "support-bot", "--tenant", "acme", "--input", "Refund?", "--outcome", "success", "--score", "0.5"],
  ["record", "--agent", "support-bot", "--tenant", "acme", "--input", "Cancel?", "--outcome", "failure"],
  ["history", "--agent", "support-bot", "--tenant", "acme"]
];

export async function main(keep = false) {
  const dir = mkdtempSync(join(tmpdir(), "omega-living-agents-"));
  const runs = COMMANDS.map((args) => omega(["living-agents", ...args], dir));
  for (const run of runs) process.stdout.write(run.stdout);
  if (!keep) rmSync(dir, { recursive: true, force: true });
  return { dir, runs };
}

if (process.argv[1] === import.meta.filename) await main();
