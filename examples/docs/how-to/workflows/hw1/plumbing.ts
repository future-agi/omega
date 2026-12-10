// Test plumbing shared by the workflow how-tos' checks: a temporary directory, the built `omega`
// CLI run as a separate process, a TypeScript child process that can be killed, and id redaction so
// the pages' output blocks stay the same from run to run. Nothing here is shown on a page.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
export const CLI = join(REPO, "packages/cli/dist/index.js");
const PRELOAD = pathToFileURL(join(REPO, "examples/docs/_shared/preload.ts")).href;

/** A new empty directory, with symlinks resolved (on macOS the temp directory is behind one). */
export function tempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** The environment of a child process: no model keys, the test's store key, no update check, and `HOME` in the temp dir. */
export function childEnv(dir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: dir,
    NODE_NO_WARNINGS: "1",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_STORE_KEY: process.env.OMEGA_STORE_KEY
  };
}

export interface CliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `omega <args>` with the built CLI, in `dir`, as a person at a terminal would. */
export function omega(dir: string, args: readonly string[]): CliResult {
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env: childEnv(dir), encoding: "utf8" });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** Start a TypeScript file as its own Node process, with the snippet runner's loaders. */
export function spawnTs(file: string, args: readonly string[], dir: string): ChildProcess {
  return spawn(process.execPath, ["--import", "tsx", "--import", PRELOAD, file, ...args], {
    cwd: REPO,
    env: childEnv(dir),
    stdio: ["ignore", "pipe", "pipe"]
  });
}

/** Wait until `ready()` is true, polling every 25 ms; fail after `timeoutMs`. */
export async function waitUntil(ready: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  for (const started = Date.now(); !ready(); ) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Kill a child with SIGKILL once `ready()` holds, and report how it exited. */
export async function killWhen(child: ChildProcess, ready: () => boolean, what: string) {
  let stderr = "";
  child.stderr?.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  try {
    await waitUntil(() => {
      if (child.exitCode !== null) throw new Error(`the child exited before ${what}:\n${stderr}`);
      return ready();
    }, what);
  } finally {
    child.kill("SIGKILL");
  }
  return exited;
}

const IDS = /\b(workflow_run|workflow_checkpoint|trace|run|session)_[0-9a-f-]{36}\b/g;

/** Replace the named ids with their labels, then every other run, trace or checkpoint id with a placeholder. */
export function redact(text: string, labels: Readonly<Record<string, string>> = {}): string {
  let out = text;
  for (const [id, label] of Object.entries(labels)) out = out.split(id).join(label);
  return out.replace(IDS, (_match, kind: string) => `<${kind}>`);
}
