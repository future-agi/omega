// How-to "Use the Omega Hub": the page's commands, run on this checkout's built CLI with a throwaway
// HOME and project folder, no keys and no network. It shows an entry, adds it to a project, and runs
// it with no key. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/hub/use-the-omega-hub.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { omega, type CliRun } from "../ht1/omega-cli.ts";

/** The entry the page uses: an app with a web page, two tools and a scripted model. */
export const ENTRY = "cafe-chat-page";
export const MANIFEST = "hub/cafe-chat-page/omega.hub.json";

/** Run `omega hub <args>` in a fresh project folder. */
export function hub(args: readonly string[], project: string, extra: Record<string, string> = {}): CliRun {
  return omega(["hub", ...args], project, project, extra);
}

export async function main() {
  const project = mkdtempSync(join(tmpdir(), "omega-hub-howto-"));
  try {
    const added = hub(["add", ENTRY, "--local"], project);
    const run = hub(["run", ENTRY, "--local"], project);
    console.log(`$ omega hub add ${ENTRY} --local`);
    console.log(added.stdout.trimEnd());
    console.log(`$ omega hub run ${ENTRY} --local`);
    console.log(run.stdout.trimEnd());
    return { added, run };
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
