// Test helper for the tools how-tos: run this checkout's built `omega` CLI in a child process, with a
// throwaway HOME and OMEGA_HOME so nothing reaches the real ~/.omega, no model keys, no OMEGA_*
// settings from the shell but the test's store key, and no update check. On these pages `omega` means
// `node packages/cli/dist/index.js`.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const OMEGA_CLI = fileURLToPath(new URL("../../../../../packages/cli/dist/index.js", import.meta.url));

export interface CliRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** A clean environment for a child process: PATH, the locale and the test's store key, plus `extra`. */
export function cleanEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "LANG", "TMPDIR", "SYSTEMROOT", "OMEGA_STORE_KEY"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, NODE_NO_WARNINGS: "1", NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1", ...extra };
}

/** Run `omega <args>` in `cwd`, with HOME at `home` and OMEGA_HOME at `<home>/.omega`. */
export function omega(args: readonly string[], cwd: string, home: string, extra: Record<string, string> = {}): CliRun {
  const env = cleanEnv({ HOME: home, OMEGA_HOME: `${home}/.omega`, ...extra });
  const run = spawnSync(process.execPath, [OMEGA_CLI, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

export async function main() {
  return OMEGA_CLI.endsWith("index.js");
}

if (process.argv[1] === import.meta.filename) console.log(await main());
