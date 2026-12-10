// The `omega prompt` commands on the prompts page, run against a new store in a temporary
// directory. Prints each command and what it printed, so the page's output block is CI-checked.
// Run from the repository root after `pnpm build`:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = "packages/cli/dist/index.js";

/** The commands, in order. `{v1}` and `{v2}` stand for the ids the first two commands print. */
export const COMMANDS: readonly (readonly string[])[] = [
  ["version", "--prompt-id", "support-triage", "--name", "Support triage",
    "--template", "Classify the ticket as billing, bug or other."],
  ["version", "--prompt-id", "support-triage", "--name", "Support triage",
    "--template", "Classify the ticket. Reply with one word: billing, bug or other."],
  ["version", "--prompt-id", "ticket-message", "--name", "Ticket message", "--role", "user",
    "--template", "Ticket from a {{plan}} customer: {{ticket}}", "--variable", "plan:string=free"],
  ["from-spec", "--spec", "examples/docs/components/agents/order-support.agent.json"],
  ["list"],
  ["get", "latest", "--prompt-id", "support-triage"],
  ["diff", "--from", "{v1}", "--to", "{v2}"],
  ["render", "latest", "--prompt-id", "ticket-message", "--var", "ticket=Where is my invoice?"],
  ["render", "latest", "--prompt-id", "ticket-message"]
];

const quote = (arg: string) => (/^[\w@%+=:,./{}-]+$/.test(arg) ? arg : `"${arg}"`);

export function main(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-prompt-cli-"));
  const ids: Record<string, string> = {};
  const lines: string[] = [];
  try {
    for (const command of COMMANDS) {
      const args = command.map((arg) => arg.replace(/\{(v\d)\}/, (_, id: string) => ids[id] ?? id));
      lines.push(`$ omega prompt ${args.map(quote).join(" ")} --store prompts.json`);
      const store = join(dir, "prompts.json");
      const run = spawnSync(process.execPath, [CLI, "prompt", ...args, "--store", store], {
        encoding: "utf8",
        env: { ...process.env, NODE_NO_WARNINGS: "1" }
      });
      const printed = (run.stdout + run.stderr).trimEnd();
      if (run.status !== 0) lines.push(`${printed.split("\n")[0]} (exit ${run.status})`);
      else lines.push(printed);
      const stored = /^prompt (promptv_\w+) v\d+ stored \(support-triage\)$/.exec(run.stdout.trim());
      if (stored) ids[`v${Object.keys(ids).length + 1}`] = stored[1]!;
    }
    return lines;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(main().join("\n"));
