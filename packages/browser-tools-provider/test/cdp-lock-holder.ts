// Another provider process for the scope-lock tests: a second Node process that loads the lock-file module on its own
// (type stripping, no build) and holds a browser's lock file with a scope until it is told to release or is killed.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CDP_ENDPOINT_LOCK_DIRECTORY, describeCdpEndpoint } from "../src/cdp-endpoint-scope.js";
import type { CdpEndpointScope } from "../src/cdp-endpoint-lockfile.js";

const LOCKFILE_MODULE = pathToFileURL(fileURLToPath(new URL("../src/cdp-endpoint-lockfile.ts", import.meta.url))).href;
const SCRIPT = `
const [moduleUrl, directory, key, endpoint, scopeJson] = process.argv.slice(2);
const { canonicalCdpEndpointScope, takeCdpEndpointLock } = await import(moduleUrl);
const { scope, described } = canonicalCdpEndpointScope(JSON.parse(scopeJson));
const taken = takeCdpEndpointLock(directory, key, endpoint, scope, described);
if ("conflict" in taken) {
  process.stdout.write(JSON.stringify({ conflict: taken.conflict }) + "\\n");
  process.exit(0);
}
process.stdout.write(JSON.stringify({ held: true, pid: process.pid }) + "\\n");
process.stdin.on("data", () => { taken.release(); process.stdout.write(JSON.stringify({ released: true }) + "\\n"); process.exit(0); });
`;

export interface CdpLockHolder {
  readonly child: ChildProcessWithoutNullStreams;
  readonly pid: number;
  /** `{ held: true, pid }`, or `{ conflict: { pid, host, described } }` when another process holds another scope. */
  readonly answer: Record<string, unknown>;
  /** Tells the process to release its entry, and waits for it to exit. */
  release(): Promise<void>;
  /** Kills the process without a release (its entry is then stale), and waits for it to exit. */
  kill(): Promise<void>;
}

let scriptDirectory: string | undefined;

function script(): string {
  scriptDirectory ??= mkdtempSync(join(tmpdir(), "omega-cdp-lock-holder-"));
  const path = join(scriptDirectory, "hold.mjs");
  writeFileSync(path, SCRIPT);
  return path;
}

/** Removes the holder script's directory. */
export function removeCdpLockHolderScript(): void {
  if (scriptDirectory !== undefined) rmSync(scriptDirectory, { recursive: true, force: true });
  scriptDirectory = undefined;
}

function nextLine(child: ChildProcessWithoutNullStreams): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffered = "";
    const onData = (chunk: Buffer): void => {
      buffered += chunk.toString("utf8");
      const end = buffered.indexOf("\n");
      if (end < 0) return;
      child.stdout.off("data", onData);
      resolve(JSON.parse(buffered.slice(0, end)) as Record<string, unknown>);
    };
    child.stdout.on("data", onData);
    child.once("exit", (code) => reject(new Error(`the lock holder exited (${code}) before it answered`)));
  });
}

function exited(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

/**
 * Starts a process that takes the lock file of the browser `key` names, in `stateDirectory`, with `scope`, as a
 * provider with that state directory attached to `endpoint` would.
 */
export async function startCdpLockHolder(stateDirectory: string, key: string, endpoint: string, scope: CdpEndpointScope): Promise<CdpLockHolder> {
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--no-warnings", script(), LOCKFILE_MODULE, join(stateDirectory, CDP_ENDPOINT_LOCK_DIRECTORY), key, describeCdpEndpoint(endpoint), JSON.stringify(scope)],
    { stdio: ["pipe", "pipe", "pipe"] }
  );
  const answer = await nextLine(child);
  return {
    child,
    pid: child.pid ?? 0,
    answer,
    release: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const released = nextLine(child).catch(() => undefined);
        child.stdin.write("release\n");
        await released;
      }
      await exited(child);
    },
    kill: async () => {
      child.kill("SIGKILL");
      await exited(child);
    }
  };
}
