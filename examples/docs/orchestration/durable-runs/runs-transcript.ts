// The `omega runs` commands on the durable-runs page, run in a temp directory with the keyless echo
// model: queue two runs, pause one, list, re-queue it, cancel the other. Prints each command and what it
// printed, with run ids and times replaced by placeholders. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve("packages/cli/dist/index.js");
const STORE = ["--run-store", "runs.json"];
const queue = (ticket: string) => ["run", "--spec", "triage.agent.json", "--input", ticket, "--durable", "--queued", ...STORE];

/** Each command, given the ids of the runs queued so far (`<run-1>`, `<run-2>`). */
export const COMMANDS: readonly ((ids: readonly string[]) => readonly string[])[] = [
  () => queue("Ticket 102: I was charged twice."),
  () => queue("Ticket 103: the export is empty."),
  (ids) => ["runs", "pause", ids[0]!, "--reason", "Waiting on refund approval.", ...STORE],
  () => ["runs", "list", ...STORE],
  (ids) => ["runs", "resume", ids[0]!, ...STORE],
  (ids) => ["runs", "cancel", ids[1]!, ...STORE],
  (ids) => ["runs", "resume", ids[1]!, ...STORE],
  () => ["runs", "list", "--status", "queued", ...STORE]
];

const quote = (arg: string) => (/^[\w@%+=:,./<>-]+$/.test(arg) ? arg : `"${arg}"`);

export function main(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-durable-runs-cli-"));
  const lines: string[] = [];
  const ids: string[] = [];
  const placeholder = (id: string) => {
    if (!ids.includes(id)) ids.push(id);
    return `<run-${ids.indexOf(id) + 1}>`;
  };
  try {
    copyFileSync("examples/docs/orchestration/durable-runs/triage.agent.json", join(dir, "triage.agent.json"));
    for (const command of COMMANDS) {
      const args = command(ids);
      const run = spawnSync(process.execPath, [CLI, ...args], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, NODE_NO_WARNINGS: "1" }
      });
      let printed = `${run.stdout}${run.stderr}`.trimEnd()
        .replace(/durable_run_[0-9a-f-]{36}/g, placeholder)
        .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, "<time>")
        .replace(/(?:just now|\d+[smhd] ago) +/g, "<age>    ");
      for (let i = 0; i < ids.length; i += 1) {
        const shortId = ids[i]!.replace(/^durable_run_/, "").slice(0, 8);
        if (shortId.length === 8) printed = printed.replaceAll(shortId, `<run-${i + 1}>`);
      }
      const shown = args.map((arg) => (ids.includes(arg) ? `<run-${ids.indexOf(arg) + 1}>` : arg));
      lines.push(`$ omega ${shown.map(quote).join(" ")}`, printed, `(exit ${run.status})`, "");
    }
    return lines.slice(0, -1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(main().join("\n"));
