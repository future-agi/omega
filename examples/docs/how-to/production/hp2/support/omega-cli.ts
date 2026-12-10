// Test plumbing for the eval how-to pages, never shown on a page: run the built CLI (`omega`) in a
// scratch copy of a project, with its own HOME and a small fixed environment. Commands run
// asynchronously, so a stand-in model server in the test's own process can answer them.
import { spawn } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The built CLI in this checkout: what the `omega` command of the installation page runs. */
export const OMEGA_CLI = fileURLToPath(new URL("../../../../../../packages/cli/dist/index.js", import.meta.url));

export interface CommandRun {
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** A scratch project: a copy of a directory, with its own HOME and an `omega` command on PATH. */
export interface ScratchProject {
  readonly dir: string;
  env(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv;
  /** Run `omega <args>` in the project directory. */
  omega(args: readonly string[], extra?: Readonly<Record<string, string>>): Promise<CommandRun>;
  /** Run a shell script with bash in the project directory. */
  bash(script: string, extra?: Readonly<Record<string, string>>): Promise<CommandRun>;
  write(path: string, content: string): void;
  read(path: string): string;
  readJson<T>(path: string): T;
  remove(): void;
}

function run(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<CommandRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (exit) => resolve({ exit, stdout, stderr }));
  });
}

/** Copy `from` (or nothing) into a new temporary directory, with an `omega` shim and its own HOME. */
export function scratchProject(from: string | null, prefix = "omega-hp2-"): ScratchProject {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = mkdtempSync(join(tmpdir(), `${prefix}home-`));
  const bin = mkdtempSync(join(tmpdir(), `${prefix}bin-`));
  if (from !== null) cpSync(from, dir, { recursive: true });
  const shim = join(bin, "omega");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${OMEGA_CLI}" "$@"\n`);
  chmodSync(shim, 0o755);
  // No inherited credentials or trace settings: the CLI routes nothing to a real vendor or collector. The
  // test's store key is passed, so the test and the CLI open the same encrypted run store.
  const env = (extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv => ({
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    TMPDIR: tmpdir(),
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_STORE_KEY: process.env.OMEGA_STORE_KEY,
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    ...extra
  });
  return {
    dir,
    env,
    omega: (args, extra) => run(process.execPath, [OMEGA_CLI, ...args], dir, env(extra)),
    bash: (script, extra) => run("bash", ["-c", script], dir, env(extra)),
    write: (path, content) => writeFileSync(join(dir, path), content),
    read: (path) => readFileSync(join(dir, path), "utf8"),
    readJson: <T>(path: string) => JSON.parse(readFileSync(join(dir, path), "utf8")) as T,
    remove() {
      for (const path of [dir, home, bin]) rmSync(path, { recursive: true, force: true });
    }
  };
}

/** Replace what changes from run to run (ids, ports, times, paths) with a fixed placeholder. */
export function mask(text: string): string {
  return text
    .replace(/trace_[0-9a-f-]{8,36}/g, "<trace id>")
    .replace(/learn_[0-9a-f-]{36}/g, "<learning id>")
    .replace(/online_eval_worker_run_[0-9a-f]{16}/g, "<worker run id>")
    .replace(/rel_[0-9a-f]{16}/g, "<release id>")
    .replace(/exp_[0-9a-f-]{36}/g, "<experiment id>")
    .replace(/retain_[0-9a-f-]{36}/g, "<proposal id>")
    .replace(/http:\/\/127\.0\.0\.1:\d+/g, "http://127.0.0.1:<port>")
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>");
}
