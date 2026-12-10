// The `omega durable-task` commands on the scheduling page, run in a temporary directory with the
// keyless echo model and a pinned clock. Prints each command and what it printed, with run ids and
// the worker's process id replaced by placeholders. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve("packages/cli/dist/index.js");
const HERE = "examples/docs/orchestration/scheduling-and-queues";

export const COMMANDS: readonly (readonly string[])[] = [
  ["durable-task", "schedule-plan", "--schedule-id", "nightly", "--task-id", "digest",
    "--cadence", "daily", "--last-run-at", "2026-09-24T02:00:00.000Z", "--now", "2026-09-25T01:45:00.000Z"],
  ["durable-task", "due-run", "--spec", "digest.agent.json", "--schedule-file", "nightly.schedule.json",
    "--input-template", "Write the digest for {epochId}.", "--run-store", "runs.sqlite",
    "--now", "2026-09-25T02:00:07.000Z"],
  ["durable-task", "due-run", "--spec", "digest.agent.json", "--schedule-file", "nightly.schedule.json",
    "--run-store", "runs.sqlite", "--now", "2026-09-25T02:15:00.000Z"],
  ["worker", "--run-store", "runs.sqlite", "--max-runs", "10"]
];

const quote = (arg: string) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `"${arg}"`);

export function main(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-task-cli-"));
  const lines: string[] = [];
  const ids = new Map<string, string>();
  try {
    for (const file of ["digest.agent.json", "nightly.schedule.json"]) {
      copyFileSync(join(HERE, file), join(dir, file));
    }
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
