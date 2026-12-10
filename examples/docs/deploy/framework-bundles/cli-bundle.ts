// The command behind the "From a spec file" variation: copy support.agent.json into a new directory,
// run `omega framework bundle` on it there, and print what it prints. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { runOmega, tempProject } from "./run-omega.ts";

export const SPEC = join(import.meta.dirname, "support.agent.json");

/** The flags the page shows, in the order it shows them. */
export const BUNDLE_ARGS: readonly string[] = [
  "framework", "bundle",
  "--spec", "support.agent.json",
  "--name", "Support Desk",
  "--version", "1.0.0",
  "--case-id", "gift-return",
  "--case-input", "Can I return a gift?",
  "--expected-output-contains", "30 days"
];

export async function main() {
  const project = await tempProject();
  try {
    await copyFile(SPEC, join(project, "support.agent.json"));
    const run = runOmega(BUNDLE_ARGS, project);
    const lines = run.stdout.trimEnd().split("\n");
    if (run.code !== 0) lines.push(`(exit ${run.code}) ${run.stderr.trim()}`);
    for (const line of lines) console.log(line);
    return lines;
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
