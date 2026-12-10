// Tutorial "Share your agent, team or skill", step 4, as CI runs it: the translator as files in
// agent/, checked with the built `omega` CLI in a temporary copy of the folder, with its own HOME and
// OMEGA_HOME. The author validates the spec and writes its contract; a reviewer compares the spec with
// the committed contract, before and after an edit that gives the agent a tool. It prints each command
// and the lines of its output the page shows.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/share-your-agent/04-agent-files.ts
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { omega, type CliRun } from "../../how-to/tools/ht1/omega-cli.ts";

export const AGENT_DIR = fileURLToPath(new URL("./agent", import.meta.url));

export interface Step {
  readonly command: string;
  readonly run: CliRun;
  /** The lines of standard output the page shows. */
  readonly shown: readonly string[];
}

const pick = (text: string, pattern: RegExp) => text.split("\n").filter((line) => pattern.test(line));

export async function main(): Promise<Step[]> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-share-agent-")));
  const home = join(dir, "home");
  const folder = join(dir, "agent");
  mkdirSync(home);
  cpSync(AGENT_DIR, folder, { recursive: true });
  const steps: Step[] = [];
  const step = (command: string, args: string[], pattern: RegExp) => {
    const run = omega(args, folder, home);
    steps.push({ command, run, shown: pick(run.stdout, pattern) });
  };
  try {
    step("omega validate --spec omega.agent.json", ["validate", "--spec", "omega.agent.json"], /./);
    step(
      "omega contract --spec omega.agent.json --version-out omega.contract.json",
      ["contract", "--spec", "omega.agent.json", "--version-out", "omega.contract.json"],
      /^(Skills|Tools|Runnable|Contract version written):/
    );
    const diff = ["contract", "--spec", "omega.agent.json", "--diff-from", "omega.contract.json"];
    step("omega contract --spec omega.agent.json --diff-from omega.contract.json", diff, /^Contract diff|\$\.tools\[/);
    const spec = JSON.parse(readFileSync(join(folder, "omega.agent.json"), "utf8"));
    writeFileSync(join(folder, "omega.agent.json"), JSON.stringify({ ...spec, tools: ["remember"] }));
    const again = "omega contract --spec omega.agent.json --diff-from omega.contract.json   # after the edit";
    step(again, diff, /^Contract diff|\$\.tools\[/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const { command, run, shown } of steps) {
    console.log(`$ ${command}`);
    for (const line of shown) console.log(line);
    console.log(`(exit ${run.status})`);
  }
  return steps;
}

if (process.argv[1] === import.meta.filename) await main();
