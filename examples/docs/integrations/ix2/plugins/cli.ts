// Test helper for the plugins and packs page: run the built omega CLI in a child process with a
// throwaway HOME and OMEGA_HOME, so nothing reaches the real ~/.omega, and the update check off.
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
export const OMEGA_CLI = fileURLToPath(new URL("../../../../../packages/cli/dist/index.js", import.meta.url));

export interface CliResult {
  readonly exit: number;
  readonly stdout: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly json: any;
}

export function omegaCli(cwd: string, home: string) {
  return async (args: readonly string[], extraEnv: Record<string, string> = {}): Promise<CliResult> => {
    const env = { PATH: process.env.PATH ?? "", HOME: cwd, OMEGA_HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", ...extraEnv };
    let exit = 0;
    let stdout = "";
    try {
      ({ stdout } = await run(process.execPath, [OMEGA_CLI, ...args], { cwd, env, timeout: 60_000 }));
    } catch (error) {
      const failed = error as { code?: number; stdout?: string };
      exit = typeof failed.code === "number" ? failed.code : 1;
      stdout = failed.stdout ?? "";
    }
    let json: unknown = null;
    try {
      json = JSON.parse(stdout);
    } catch {
      json = null;
    }
    return { exit, stdout, json };
  };
}
