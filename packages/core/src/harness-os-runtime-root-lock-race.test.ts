// One live harness per rootDir: simultaneous acquisitions of the root lock across OS processes.
//
// harness-os-runtime-root-lock.test.ts covers the lock's refusal and takeover rules in one process.
// This file starts several processes that call acquireRootLock on one root at the same instant, from
// an empty root and from a stale lock, and checks that exactly one wins: the lock is published
// complete, and a stale lock is removed only by the contender holding its takeover marker.

import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { HARNESS_ROOT_LOCK_FILE } from "./harness-os/runtime/root-lock.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, "..");
const ROOT_LOCK_SOURCE = pathToFileURL(path.join(HERE, "harness-os", "runtime", "root-lock.ts")).href;
/** A pid that cannot be running: the lock a crashed harness leaves behind. */
const DEAD_PID = 2 ** 22 + 12345;
const STALE = `${JSON.stringify({ pid: DEAD_PID, hostname: hostname(), instanceId: "crashed", acquiredAt: "2026-01-01T00:00:00.000Z" })}\n`;

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-root-lock-race-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

interface ChildOutcome {
  readonly result: string;
}

/**
 * Starts `workers` processes that each wait at a barrier, then call acquireRootLock on `rootDir` at the
 * same moment. A process that gets the lock holds it until every process has reported.
 */
async function raceProcesses(rootDir: string, workers: number): Promise<readonly ChildOutcome[]> {
  const gate = path.join(rootDir, "..", `${path.basename(rootDir)}.gate`);
  const release = path.join(rootDir, "..", `${path.basename(rootDir)}.release`);
  const script = [
    `import { existsSync } from "node:fs";`,
    `import { acquireRootLock } from ${JSON.stringify(ROOT_LOCK_SOURCE)};`,
    `const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));`,
    `console.log("READY");`,
    `while (!existsSync(process.env.OMEGA_RACE_GATE)) await wait(2);`,
    `let lock;`,
    `try { lock = acquireRootLock(process.env.OMEGA_RACE_ROOT); console.log(JSON.stringify({ result: "acquired" })); }`,
    `catch (error) { console.log(JSON.stringify({ result: error?.code ?? String(error) })); }`,
    `if (lock) { while (!existsSync(process.env.OMEGA_RACE_RELEASE)) await wait(5); lock.release(); }`
  ].join("\n");
  const children = Array.from({ length: workers }, () =>
    spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      cwd: PACKAGE_ROOT,
      env: { ...process.env, OMEGA_RACE_GATE: gate, OMEGA_RACE_RELEASE: release, OMEGA_RACE_ROOT: rootDir },
      stdio: ["ignore", "pipe", "pipe"]
    })
  );
  const outs = children.map(() => "");
  const errs = children.map(() => "");
  children.forEach((child, index) => {
    child.stdout.on("data", (chunk) => (outs[index] += String(chunk)));
    child.stderr.on("data", (chunk) => (errs[index] += String(chunk)));
  });
  const exits = children.map((child) => new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? -1))));
  const waitFor = async (done: () => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 90_000;
    while (!done()) {
      if (Date.now() > deadline) {
        children.forEach((child) => child.kill("SIGKILL"));
        throw new Error(`${what} timed out. stderr: ${JSON.stringify(errs)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    await waitFor(() => outs.every((out) => out.includes("READY")), "barrier");
    writeFileSync(gate, "go\n");
    await waitFor(() => outs.every((out) => out.includes("{")), "results");
  } finally {
    writeFileSync(release, "go\n");
  }
  const codes = await Promise.all(exits);
  expect(codes, `exit codes; stderr: ${JSON.stringify(errs)}`).toEqual(codes.map(() => 0));
  return outs.map((out) => JSON.parse(out.split("\n").find((line) => line.startsWith("{")) ?? "{}") as ChildOutcome);
}

describe("simultaneous root-lock acquisitions across processes", () => {
  it(
    "exactly one of six processes gets the root, from an empty root and from a stale lock",
    async () => {
      for (const stale of [false, true, false, true]) {
        const rootDir = scratchDir();
        if (stale) writeFileSync(path.join(rootDir, HARNESS_ROOT_LOCK_FILE), STALE);
        const outcomes = await raceProcesses(rootDir, 6);
        const results = outcomes.map((outcome) => outcome.result).sort();
        expect(results, `stale=${stale}`).toEqual(["acquired", ...Array<string>(5).fill("invalid_options")]);
        // Every holder released, and no takeover marker or temporary file was left behind.
        expect(readdirSync(rootDir)).toEqual([]);
      }
    },
    240_000
  );
});
