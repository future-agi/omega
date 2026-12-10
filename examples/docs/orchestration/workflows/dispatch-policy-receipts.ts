// `omega workflow dispatch-policy-receipt`: record a reviewed dispatch-policy promotion, list it, and
// write it into memory, in a temporary directory. Prints each command and what it printed, so the
// workflows page's output block is CI-checked. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve("packages/cli/dist/index.js");

/** The commands, in order. */
export const COMMANDS: readonly (readonly string[])[] = [
  ["save", "--receipt-id", "route-review-fast", "--candidate-id", "fast-reviewer",
    "--memory-id", "routing-fast-reviewer", "--route", "review", "--reviewer", "ops-lead",
    "--policy-patch", "Send reviews to the fast reviewer after a failed handoff.",
    "--evidence", "eval:routing-2026-10", "--promotion-gate", "minimum-score:0.9",
    "--current-score", "0.72", "--expected-score", "0.94", "--score-delta", "0.22"], // (1)
  ["list", "--route", "review"], // (2)
  ["materialize-memory", "route-review-fast"], // (3)
  ["materialize-memory", "route-review-fast", "--agent-id", "release-router"], // (4)
  ["materialize-memory", "route-review-fast", "--agent-id", "release-router"] // (5)
];

const quote = (arg: string) => (/^[\w@%+=:,./<>-]+$/.test(arg) ? arg : `"${arg}"`);

export function main(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-dispatch-receipts-"));
  const lines: string[] = [];
  try {
    for (const command of COMMANDS) {
      const run = spawnSync(process.execPath, [CLI, "workflow", "dispatch-policy-receipt", ...command], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, NODE_NO_WARNINGS: "1" }
      });
      const printed = `${run.stdout}${run.stderr}`.trimEnd()
        .replace(/\b[0-9a-f]{64}\b/g, "<sha256>")
        .replace(/\bmem_[0-9a-f-]{36}\b/g, "<memory-id>")
        .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<time>");
      lines.push(`$ omega workflow dispatch-policy-receipt ${command.map(quote).join(" ")}`, printed, `(exit ${run.status})`, "");
    }
    return lines.slice(0, -1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(main().join("\n"));
