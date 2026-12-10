// The online-evals transcript on the release-gates page: a release, one production-style run recorded
// in a durable run store, and the online eval window over it, three ways. Run against the built CLI in
// a scratch copy of cookbook 54's agent; release ids vary, so they are masked.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(process.cwd(), "packages/cli/dist/index.js");
export const SPEC = "examples/cookbook/54-ci-release-gate/agent/omega.agent.json";

export function main(): { lines: string[]; exits: number[] } {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-online-"));
  const home = mkdtempSync(join(tmpdir(), "omega-docs-online-home-"));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete env[name];
  const omega = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8" });
  const quote = (arg: string) => (/^[\w@%+=:,./<>-]+$/.test(arg) ? arg : `"${arg}"`);
  const lines: string[] = [];
  const exits: number[] = [];
  try {
    copyFileSync(SPEC, join(dir, "omega.agent.json"));
    const created = omega(["release", "create", "--spec", "omega.agent.json", "--json"]);
    const id = (JSON.parse(created.stdout) as { release: { id: string } }).release.id;
    const steps: string[][] = [
      ["run", "--spec", "omega.agent.json", "--input", "Ticket: login fails with 500", "--durable", "--run-store", ".omega/runs.json"],
      ["release", "online-evals", id, "--run-store", ".omega/runs.json"],
      ["release", "online-evals", id, "--run-store", ".omega/runs.json", "--include-unpinned"],
      ["release", "online-evals", id, "--run-store", ".omega/runs.json", "--include-unpinned", "--min-observations", "5"]
    ];
    for (const args of steps) {
      const run = omega(args);
      lines.push(`$ omega ${args.map(quote).join(" ").replace(id, "<release id>")}`);
      const shown = run.stdout.split("\n").filter((line) => /^(Omega release online eval|Observations|Online eval|No fresh|Run store)/.test(line));
      lines.push(...shown, `(exit ${run.status})`);
      exits.push(run.status ?? -1);
    }
    return { lines, exits };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(main().lines.join("\n"));
