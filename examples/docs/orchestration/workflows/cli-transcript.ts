// The `omega workflow` commands on the workflows page, run in a temporary directory with the
// keyless echo provider. Prints each command and what it printed, with run, trace and checkpoint
// ids replaced by placeholders, so the page's output block is CI-checked. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve("packages/cli/dist/index.js");
const HERE = "examples/docs/orchestration/workflows";

/** The commands, in order; `<runId>` stands for the id the run command printed. */
export const COMMANDS: readonly (readonly string[])[] = [
  ["validate", "review.workflow.json"],
  ["run", "review.workflow.json", "--spec", "drafter.agent.json",
    "--input", "Faster cold start; fixes the login loop", "--run-store", "runs.json"],
  ["approvals", "--run-store", "runs.json"],
  ["approve", "<runId>", "--approval", "release-manager", "--reason", "Ship it.", "--run-store", "runs.json"],
  ["list", "--run-store", "runs.json"],
  ["resume", "<runId>", "--run-store", "runs.json"]
];

const IDS = /\b(workflow_run|workflow_checkpoint|trace|run|session)_[0-9a-f-]{36}\b/g;
const quote = (arg: string) => (/^[\w@%+=:,./<>-]+$/.test(arg) ? arg : `"${arg}"`);

export function main(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-workflow-cli-"));
  const lines: string[] = [];
  let runId = "";
  try {
    for (const file of ["review.workflow.json", "drafter.agent.json"]) copyFileSync(join(HERE, file), join(dir, file));
    for (const command of COMMANDS) {
      const args = command.map((arg) => (arg === "<runId>" ? runId : arg));
      const run = spawnSync(process.execPath, [CLI, "workflow", ...args], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, NODE_NO_WARNINGS: "1" }
      });
      runId ||= /^Run: (workflow_run_\S+)$/m.exec(run.stdout)?.[1] ?? "";
      const printed = `${run.stdout}${run.stderr}`.trimEnd()
        .replace(/^Output: .*$/m, (line) => (line.length > 120 ? `${line.slice(0, 117)}...` : line))
        .replace(IDS, (_, kind: string) => `<${kind}>`);
      lines.push(`$ omega workflow ${command.map(quote).join(" ")}`, printed, `(exit ${run.status})`, "");
    }
    return lines.slice(0, -1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(main().join("\n"));
