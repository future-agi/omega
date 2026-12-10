// Test helper for the Governance and audit page: run this checkout's built `omega` CLI with no model keys
// and no update check. On these pages `omega` means `node packages/cli/dist/index.js`.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));

export interface CliRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `omega <args>` in `cwd`. */
export function omega(args: readonly string[], cwd: string): CliRun {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/_API_KEY$|^OTEL_|^OMEGA_(?!STORE_KEY$)/.test(key)) env[key] = value;
  }
  Object.assign(env, { OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" });
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

export async function main() {
  return omega(["--version"], process.cwd());
}
