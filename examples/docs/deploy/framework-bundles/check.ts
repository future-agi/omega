// The command behind "Check that it works": write the bundle into a new directory, then run
// `omega framework check` and `omega framework status` on it there, and print what each prints.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { rm } from "node:fs/promises";
import { main as writeBundle } from "./bundle.ts";
import { runOmega, tempProject } from "./run-omega.ts";

export const MANIFEST = ".omega/framework/support-desk/omega.framework.json";

export async function main() {
  const project = await tempProject();
  const lines: string[] = [];
  try {
    const log = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(" "));
    try {
      await writeBundle(project);
    } finally {
      console.log = log;
    }
    for (const command of ["check", "status"]) {
      const run = runOmega(["framework", command, MANIFEST], project);
      lines.push(`$ omega framework ${command} ${MANIFEST}`, ...run.stdout.trimEnd().split("\n"));
      if (run.code !== 0) lines.push(`(exit ${run.code}) ${run.stderr.trim()}`);
    }
  } finally {
    await rm(project, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
