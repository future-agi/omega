// Test helper for the self-improvement page: run the checkout's built `omega` CLI from the repository
// root, in a fresh home directory, with no model credentials and no update check.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const CLI = join(REPO, "packages/cli/dist/index.js");
const DROPPED = /^(?:OMEGA_(?!STORE_KEY$)|GOOGLE_APPLICATION_CREDENTIALS$|.*_API_KEY$)/;

export interface CliRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `omega <args>` from `cwd` (the repository root by default), with HOME in a new directory. */
export function omega(args: readonly string[], cwd = REPO): CliRun {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !DROPPED.test(key)) env[key] = value;
  }
  const home = mkdtempSync(join(tmpdir(), "omega-self-improvement-"));
  Object.assign(env, { HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" });
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  rmSync(home, { recursive: true, force: true });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

export async function main() {
  return omega(["learn", "help"]);
}
