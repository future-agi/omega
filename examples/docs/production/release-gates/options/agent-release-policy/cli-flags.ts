// The release policy on the command line, run against the built CLI in a scratch copy of cookbook
// 54's agent: a JSON policy, a --require-* flag on top of it, a flag beside a JSON requirement, a
// manual approval, and a policy name the CLI does not know. Only the status, the policy and the
// required gates are printed, followed by a count of the lines left out.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(process.cwd(), "packages/cli/dist/index.js");
const SPEC = "examples/cookbook/54-ci-release-gate/agent/omega.agent.json";

export const COMMANDS: readonly (readonly string[])[] = [
  ["--policy", '{"id":"canary","requireEvalPass":true}'],
  ["--policy", '{"id":"canary","requireEvalPass":true}', "--require-sdk-conformance"],
  ["--policy", '{"id":"canary","requireBenchmarkEvidence":true}', "--require-model-provider-smoke"],
  ["--policy", '{"requireManualApproval":true}', "--approve", "--reviewer", "release-lead"],
  ["--policy", "staging"]
];

const quote = (arg: string) => (arg.includes('"') ? `'${arg}'` : arg);

export function main(): { lines: string[]; exits: (number | null)[] } {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-release-policy-"));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(dir, "home"), OMEGA_NO_UPDATE_CHECK: "1" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete env[name];
  env.NODE_NO_WARNINGS = "1";
  const lines: string[] = [];
  const exits: (number | null)[] = [];
  try {
    copyFileSync(SPEC, join(dir, "omega.agent.json"));
    for (const extra of COMMANDS) {
      const args = ["release", "create", "--spec", "omega.agent.json", ...extra];
      const run = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8" });
      lines.push(`$ omega ${args.map(quote).join(" ")}`);
      const all = `${run.stdout}${run.stderr}`.trim().split("\n");
      const shown = all.filter((line) => /^(Omega release|Policy:|- REQUIRED)/.test(line) || /not valid JSON/.test(line));
      const left = all.length - shown.length;
      lines.push(...shown, ...(left > 0 ? [`(${left} more lines: the record header and the optional gates)`] : []));
      lines.push(`(exit ${run.status})`);
      exits.push(run.status);
    }
    return { lines, exits };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(main().lines.join("\n"));
