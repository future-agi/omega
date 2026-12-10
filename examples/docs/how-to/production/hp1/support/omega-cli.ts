// Test plumbing for the production how-to pages, never shown on a page: run the built CLI (`omega`)
// or a shell script that calls it, in a scratch copy of a project, with a small fixed environment.
// Commands run asynchronously, so a stand-in server in the test's own process can answer them.
import { spawn } from "node:child_process";
import { chmodSync, cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

/** A scratch project: a copy of `from` (a directory), with its own HOME and an `omega` on PATH. */
export interface ScratchProject {
  readonly dir: string;
  readonly home: string;
  /** The environment every command in this project runs with, plus what you add per call. */
  env(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv;
  /** Run `omega <args>` in the project directory. */
  omega(args: readonly string[], extra?: Readonly<Record<string, string>>): Promise<CommandRun>;
  /** Run a shell script with bash in the project directory. */
  bash(script: string, args?: readonly string[], extra?: Readonly<Record<string, string>>): Promise<CommandRun>;
  /** Write a file inside the project. */
  write(path: string, content: string): void;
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

/** Copy `from` into a new temporary directory, and give it an `omega` command and its own HOME. */
export function scratchProject(from: string | null, prefix = "omega-howto-"): ScratchProject {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const home = mkdtempSync(join(tmpdir(), `${prefix}home-`));
  const bin = mkdtempSync(join(tmpdir(), `${prefix}bin-`));
  if (from !== null) cpSync(from, dir, { recursive: true });
  // The `omega` a reader has on PATH after the installation page: here, a shim to the built CLI.
  const shim = join(bin, "omega");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${OMEGA_CLI}" "$@"\n`);
  chmodSync(shim, 0o755);
  const env = (extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv => ({
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    TMPDIR: tmpdir(),
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1",
    NODE_NO_WARNINGS: "1",
    ...extra
  });
  return {
    dir,
    home,
    env,
    omega: (args, extra) => run(process.execPath, [OMEGA_CLI, ...args], dir, env(extra)),
    bash: (script, args = [], extra) => run("bash", [script, ...args], dir, env(extra)),
    write: (path, content) => writeFileSync(join(dir, path), content),
    remove() {
      for (const path of [dir, home, bin]) rmSync(path, { recursive: true, force: true });
    }
  };
}

/** Replace what changes from run to run (ids, ports, times) with a fixed placeholder. */
export function mask(text: string): string {
  return text
    .replace(/rel_[0-9a-f]{16}/g, "<release id>")
    .replace(/eval_run_[0-9a-z_-]+/gi, "<run id>")
    .replace(/http:\/\/127\.0\.0\.1:\d+/g, "http://127.0.0.1:<port>")
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>");
}
