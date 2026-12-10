// The CLI transcript on the benchmarking page, run against the built CLIs with a throwaway HOME and
// working directory: `omega bench smoke`, `omega bench policy-presets`, and the benchmark agent's own
// `agent-harness` bin on the smoke bench with the echo model. Ids and timings vary, so they are masked.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const OMEGA = resolve("packages/cli/dist/index.js");
const HARNESS = resolve("packages/agent-harness/dist/cli.js");
export const OUT = ".omega/bench-runs/smoke-echo";

const mask = (text: string) =>
  text
    .replace(/omega-bench-smoke-[A-Za-z0-9]+/g, "omega-bench-smoke-<id>")
    .replace(/run_[0-9a-f-]{36}/g, "<run id>")
    .replace(/trace_[0-9a-f-]{36}/g, "<trace id>")
    .replace(/\(\d+ms\)/g, "(<n>ms)");

export function main(): { lines: string[]; passRate: number | null } {
  const cwd = mkdtempSync(join(tmpdir(), "omega-docs-bench-"));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: join(cwd, "home"), OMEGA_NO_UPDATE_CHECK: "1" };
  for (const name of ["GOOGLE_APPLICATION_CREDENTIALS", "OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS", "OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT"]) delete env[name];
  env.NODE_NO_WARNINGS = "1";
  const relative = (text: string) => text.split(`${realpathSync(cwd)}/`).join("").split(`${cwd}/`).join("");
  const run = (bin: string, args: string[]) => {
    const child = spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: "utf8", timeout: 120_000 });
    // Progress goes to stderr; paths are printed relative to the working directory.
    return { exit: child.status, out: relative(mask(`${child.stderr}${child.stdout}`)).trimEnd() };
  };
  const lines: string[] = [];
  try {
    const smoke = run(OMEGA, ["bench", "smoke"]);
    lines.push("$ omega bench smoke", smoke.out, `(exit ${smoke.exit})`);
    const presets = run(OMEGA, ["bench", "policy-presets"]);
    lines.push("$ omega bench policy-presets", presets.out, `(exit ${presets.exit})`);
    const args = ["bench", "run", "smoke", "--model", "echo", "--out", OUT];
    const bench = run(HARNESS, args);
    lines.push(`$ node packages/agent-harness/dist/cli.js ${args.join(" ")}`, bench.out, `(exit ${bench.exit})`);
    const scorecard = JSON.parse(readFileSync(join(cwd, OUT, "scorecard.json"), "utf8")) as {
      rollup: { passRate: number | null };
    };
    return { lines: lines.join("\n").split("\n"), passRate: scorecard.rollup.passRate };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) console.log(main().lines.join("\n"));
