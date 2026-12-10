// The command behind "Check that it works" on "Admit delegated workers": runs the page's commands
// (admit-delegated-workers.sh) against the checkout's built CLI, once with a worker that works and
// once with one that exits 3, each in a fresh project, and prints what the stores then hold. No model
// is involved. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/admit-delegated-workers-check.ts
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = fileURLToPath(new URL("../../../../../packages/cli/dist/index.js", import.meta.url));
export const SCRIPT = join(HERE, "admit-delegated-workers.sh");
export const MANIFEST = join(HERE, "worker.manifest.json");
export const WORKER = join(HERE, "worker.sh");

/** A project: the manifest, the worker, and a git repository whose greet.sh has a typo. */
export function createProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-how-to-admit-"));
  mkdirSync(join(dir, ".home"));
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "repo"));
  copyFileSync(MANIFEST, join(dir, "worker.manifest.json"));
  copyFileSync(WORKER, join(dir, "worker.sh"));
  writeFileSync(join(dir, "repo", "greet.sh"), 'echo "Helo, $1"\n');
  // `omega` on these pages is the checkout's built CLI.
  writeFileSync(join(dir, "bin", "omega"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
  chmodSync(join(dir, "bin", "omega"), 0o755);
  for (const args of [["init", "-q"], ["add", "greet.sh"], ["commit", "-q", "-m", "Add greet.sh"]]) {
    git(dir, args);
  }
  return dir;
}

/** The environment of every child: a private HOME, no OTEL_, GIT_ or OMEGA_ variables but the store key, no API keys. */
function childEnv(dir: string, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(OMEGA_(?!STORE_KEY$)|OTEL_|GIT_)|_API_KEY$/.test(key)) env[key] = value;
  }
  const path = [join(dir, "bin"), dirname(process.execPath), env.PATH ?? ""].join(":");
  return { ...env, PATH: path, HOME: join(dir, ".home"), OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1", ...extra };
}

function git(dir: string, args: string[]): void {
  const identity = ["-c", "user.name=Docs", "-c", "user.email=docs@example.invalid", "-c", "commit.gpgsign=false"];
  const run = spawnSync("git", [...identity, ...args], { cwd: join(dir, "repo"), env: childEnv(dir, {}), encoding: "utf8" });
  if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr}`);
}

export interface Kit {
  readonly status: string;
  readonly ready: boolean;
  readonly gates: readonly { readonly id: string; readonly status: string }[];
}
interface StoredRecord {
  readonly kind: string;
  readonly status: string;
  readonly artifact: { readonly files?: readonly { path: string; insertions: number; deletions: number }[] };
}

/** Run the page's commands in `dir` and read back the kit, the stores and the repository. */
export function runCommands(dir: string, env: Record<string, string> = {}) {
  // The worker does not see omega's environment, so a crash is asked for through a file it reads.
  if (env.WORKER_EXIT !== undefined) writeFileSync(join(dir, "worker-exit"), env.WORKER_EXIT);
  const run = spawnSync("/bin/sh", [SCRIPT], { cwd: dir, env: childEnv(dir, env), encoding: "utf8", timeout: 120_000 });
  const kit = JSON.parse(readFileSync(join(dir, "kit.json"), "utf8")) as Kit;
  const store = JSON.parse(readFileSync(join(dir, ".omega", "delegated-work.json"), "utf8")) as { records: StoredRecord[] };
  const greet = readFileSync(join(dir, "repo", "greet.sh"), "utf8").trim();
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr, kit, records: store.records, greet };
}

export async function main() {
  const cases: [string, Record<string, string>][] = [["a worker that works", {}], ["a worker that exits 3", { WORKER_EXIT: "3" }]];
  const results = [];
  for (const [label, env] of cases) {
    const dir = createProject();
    try {
      const result = runCommands(dir, env);
      const failed = result.kit.gates.filter((gate) => gate.status !== "passed");
      const patches = result.records.filter((record) => record.kind === "worker_patch_capture");
      console.log(label);
      console.log(`  admission: ${result.kit.status}, ready: ${result.kit.ready}`);
      console.log(`  gates not passed: ${failed.map((gate) => `${gate.id} (${gate.status})`).join(", ") || "none"}`);
      const changed = patches.flatMap((p) => p.artifact.files ?? []).map((f) => `${f.path} +${f.insertions} -${f.deletions}`);
      console.log(`  work run: ${patches.length > 0 ? `patch ${changed.join(", ")}` : "not started"}`);
      console.log(`  repo/greet.sh: ${result.greet}`);
      results.push(result);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return results;
}

if (process.argv[1] === import.meta.filename) await main();
