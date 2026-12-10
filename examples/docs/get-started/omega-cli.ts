// Test helper for the Get started pages: run the built `omega` CLI of this checkout the way a new
// user would, in a fresh home directory, with no model credentials and no update check.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The checkout's built CLI: `omega` on these pages means `node packages/cli/dist/index.js`. */
export const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));

const DROPPED = /^(?:OMEGA_(?!STORE_KEY$)|GOOGLE_APPLICATION_CREDENTIALS$|.*_API_KEY$)/;

export interface CliRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** A new empty directory to use as HOME and working directory. */
export function freshDir(prefix = "omega-get-started-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Run `omega <args>` in `cwd` with HOME set to `home`, and `input` on stdin. */
export function omega(
  args: readonly string[],
  { cwd, home = cwd, input }: { cwd: string; home?: string; input?: string }
): CliRun {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !DROPPED.test(key)) env[key] = value;
  }
  Object.assign(env, { HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" });
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60_000,
    ...(input !== undefined ? { input } : {})
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

export async function main() {
  const dir = freshDir();
  return omega(["--version"], { cwd: dir });
}
