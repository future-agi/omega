/**
 * Test fixture shared by the fake Daytona and fake E2B servers: a throwaway HOME plus a `timeout`
 * shim (macOS has no GNU timeout), and a function that runs a shell script for real inside them.
 */
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TIMEOUT_SHIM = `#!${process.execPath}
const { spawn } = require("node:child_process");
const args = process.argv.slice(2);
let kill = 0;
if (args[0] === "-k") { kill = Number(args[1]); args.splice(0, 2); }
const secs = Number(args.shift());
const child = spawn(args[0], args.slice(1), { stdio: "inherit", detached: true });
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  try { process.kill(-child.pid, "SIGTERM"); } catch {}
  if (kill > 0) setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, kill * 1000);
}, secs * 1000);
child.on("error", () => process.exit(127));
child.on("exit", (code, signal) => {
  clearTimeout(timer);
  process.exit(timedOut ? 124 : code ?? 128 + (signal === "SIGKILL" ? 9 : 15));
});
`;

export interface LocalJail {
  readonly home: string;
  /** Run `sh -c script` with the shim on PATH and HOME in the jail; resolves with output and exit code. */
  run(script: string, env: Record<string, string> | undefined, timeoutSec: number): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  dispose(): Promise<void>;
}

export async function createJail(prefix: string): Promise<LocalJail> {
  const jail = await mkdtemp(join(tmpdir(), prefix));
  const binDir = join(jail, "bin");
  await mkdir(binDir);
  await writeFile(join(binDir, "timeout"), TIMEOUT_SHIM);
  await chmod(join(binDir, "timeout"), 0o755);
  const home = join(jail, "home");
  await mkdir(home);
  return {
    home,
    run: (script, env, timeoutSec) =>
      new Promise((resolve) => {
        const child = spawn("sh", ["-c", script], { env: { PATH: `${binDir}:${process.env.PATH ?? ""}`, HOME: home, ...env } });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
        child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
        const limit = setTimeout(() => child.kill("SIGKILL"), timeoutSec * 1000);
        child.on("close", (code) => {
          clearTimeout(limit);
          resolve({ stdout, stderr, exitCode: code ?? 137 });
        });
      }),
    dispose: () => rm(jail, { recursive: true, force: true })
  };
}
