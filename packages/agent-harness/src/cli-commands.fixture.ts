import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll } from "vitest";

// The shared part of cli-commands.test.ts and cli-commands-part2.test.ts: their cases are split between the two files
// so they run side by side; each calls useCliHome().

// Real child processes through tsx; the env is scrubbed of every vendor key so "not ready" is a fact.
const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const HOME = mkdtempSync(join(tmpdir(), "ah-cli-home-"));
/** Removes the scratch HOME the CLI runs under after the calling test file. */
export function useCliHome(): void {
  afterAll(() => rmSync(HOME, { recursive: true, force: true }));
}

function runCli(
  args: readonly string[],
  cwd = PACKAGE_ROOT,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME, TMPDIR: tmpdir() };
  // Async spawn: a blocking spawnSync starves vitest's worker RPC and raises "Timeout calling onTaskUpdate".
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolveRun({ status, stdout, stderr });
    });
  });
}

const work = (name: string): string => mkdtempSync(join(tmpdir(), `ah-cli-${name}-`));

// The stderr of `run x --model echo` with the process id normalized: the pinned output of a plain run.
const PLAIN_RUN_STDERR =
  "(node) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n" +
  "(Use `node --trace-warnings ...` to show where the warning was created)\n" +
  "[agent-harness] profile=full model=echo\n" +
  "[agent-harness] status=completed turns=1 toolCalls=0\n" +
  "[agent-harness] Verification: unverified \u2014 no verifier judged this answer\n";

export { CLI, PACKAGE_ROOT, PLAIN_RUN_STDERR, runCli, work };
