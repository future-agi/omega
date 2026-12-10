// The `omega run --durable` and `omega worker` commands on the durable-runs page, run in a temp
// directory with the keyless echo model. Prints each command and what it printed, with run ids and
// the worker's process id replaced by placeholders. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve("packages/cli/dist/index.js");

export const COMMANDS: readonly (readonly string[])[] = [
  ["run", "--spec", "triage.agent.json", "--input", "Ticket 102: I was charged twice.",
    "--durable", "--queued", "--run-store", "runs.sqlite"],
  ["run", "--spec", "triage.agent.json", "--input", "Ticket 103: the export is empty.",
    "--durable", "--queued", "--run-store", "runs.sqlite"],
  ["worker", "--run-store", "runs.sqlite", "--max-runs", "10"],
  ["worker", "--run-store", "runs.sqlite", "--fail-on-idle"]
];

const quote = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg}"`);

export function main(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-cli-"));
  const lines: string[] = [];
  const ids = new Map<string, string>();
  try {
    const spec = "triage.agent.json";
    copyFileSync(`examples/docs/orchestration/durable-runs/${spec}`, join(dir, spec));
    for (const command of COMMANDS) {
      const run = spawnSync(process.execPath, [CLI, ...command], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, NODE_NO_WARNINGS: "1" }
      });
      const printed = `${run.stdout}${run.stderr}`.trimEnd()
        .replace(/durable_run_[0-9a-f-]{36}/g, (id) => {
          if (!ids.has(id)) ids.set(id, `<run-${ids.size + 1}>`);
          return ids.get(id)!;
        })
        .replace(/omega-worker-\d+/g, "omega-worker-<pid>");
      lines.push(`$ omega ${command.map(quote).join(" ")}`, printed, `(exit ${run.status})`, "");
    }
    return lines.slice(0, -1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(main().join("\n"));
