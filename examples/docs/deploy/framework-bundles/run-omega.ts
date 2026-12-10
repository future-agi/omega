// Test plumbing, not shown on the page: run the built CLI (`omega`) in a directory, the way a reader
// runs `omega framework ...` from their project, and capture what it prints.
import { spawnSync } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The built CLI in this checkout: what the `omega` shell function of the installation page runs. */
export const OMEGA_BIN = join(import.meta.dirname, "../../../../packages/cli/dist/index.js");

export interface OmegaRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `omega <args>` in `cwd` with a small, fixed environment, so no shell variable changes it. */
export function runOmega(args: readonly string[], cwd: string): OmegaRun {
  const result = spawnSync(process.execPath, [OMEGA_BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_OFFLINE: "1",
      NO_COLOR: "1",
      NODE_NO_WARNINGS: "1"
    }
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** A new empty directory under the system temp directory. */
export function tempProject(prefix = "omega-framework-bundle-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}
