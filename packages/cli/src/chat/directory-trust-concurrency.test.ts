/**
 * F29 — the directory-trust store is MACHINE-GLOBAL, so concurrent `omega` launches share one file.
 *
 * Measured before this test existed: a 12-task benchmark that started two `omega chat
 * --trust-directory trusted` processes at a time persisted 11 of 12 decisions. The append was
 * read → push → write-tmp → rename with no lock, so two processes that read the same entries each
 * wrote their own one-entry-longer copy and the last rename won. On a FRESH Omega home it is worse:
 * every process also generated its own HMAC key, the last key rename won, and every entry signed
 * under a losing key failed verification — the whole log read as tampered.
 *
 * This drives the real thing: many OS processes, one Omega home, released together at a barrier so
 * their read-modify-write windows overlap. In-process async interleaving would prove nothing here —
 * the store API is synchronous, so only separate processes can race it.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  directoryTrustKeyPath,
  directoryTrustStorePath,
  loadDirectoryTrustLog,
  recordDirectoryTrustDecision,
  resolveDirectoryKey,
  resolveDirectoryTrust
} from "./directory-trust.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** The package root: `--import tsx` resolves from here, as it does for `pnpm exec tsx`. */
const PACKAGE_ROOT = path.resolve(HERE, "..", "..");
const TRUST_MODULE = pathToFileURL(path.join(HERE, "directory-trust.ts")).href;
const LOCK_MODULE = pathToFileURL(path.join(HERE, "directory-trust-lock.ts")).href;

const WRITERS = 20;
const APPENDS_PER_WRITER = 3;

/**
 * One writer process: import the store, sleep until the shared start instant (so twenty processes
 * with different start-up costs all hit the file in the same few milliseconds), then append its
 * decisions back to back. Exit code carries any throw.
 */
const WRITER_SCRIPT = `
const trust = await import(process.env.F29_TRUST_MODULE);
const startAt = Number(process.env.F29_START_AT);
const cell = new Int32Array(new SharedArrayBuffer(4));
while (Date.now() < startAt) Atomics.wait(cell, 0, 0, Math.max(1, Math.min(20, startAt - Date.now())));
const writer = Number(process.env.F29_WRITER);
const appends = Number(process.env.F29_APPENDS);
for (let i = 0; i < appends; i += 1) {
  trust.recordDirectoryTrustDecision({
    workspaceRoot: "/work/concurrent/w" + writer + "-" + i,
    decision: (writer + i) % 2 === 0 ? "trusted" : "reduced",
    sessionId: "writer-" + writer,
    env: { OMEGA_HOME: process.env.F29_OMEGA_HOME }
  });
}
`;

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runWriter(script: string, env: Record<string, string>): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", script], {
      cwd: PACKAGE_ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

describe("directory-trust store under concurrent launches (F29)", () => {
  it(`${WRITERS} processes × ${APPENDS_PER_WRITER} appends on a fresh Omega home lose nothing and leave a verifying store`, async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-trust-concurrency-home-"));
    const work = mkdtempSync(path.join(tmpdir(), "omega-trust-concurrency-script-"));
    scratch.push(home, work);
    const script = path.join(work, "writer.mjs");
    writeFileSync(script, WRITER_SCRIPT);
    // Generous enough that every child has imported the module before the barrier opens.
    const startAt = String(Date.now() + 2_500);

    const results = await Promise.all(Array.from({ length: WRITERS }, (_, writer) => runWriter(script, {
      F29_TRUST_MODULE: TRUST_MODULE,
      F29_OMEGA_HOME: home,
      F29_START_AT: startAt,
      F29_WRITER: String(writer),
      F29_APPENDS: String(APPENDS_PER_WRITER)
    })));

    const failed = results.filter((result) => result.code !== 0);
    expect(failed.map((result) => result.stderr.slice(0, 400))).toEqual([]);

    const env = { OMEGA_HOME: home };
    const log = loadDirectoryTrustLog(env);
    // A valid store: one keyed chain, nothing quarantined as "tampered" by a racing writer.
    expect(log.chainOk).toBe(true);
    expect(log.quarantined ?? []).toEqual([]);
    // No lost entries: every append from every process is present exactly once, in one gapless order.
    expect(log.entries).toHaveLength(WRITERS * APPENDS_PER_WRITER);
    expect(log.entries.map((entry) => entry.seq)).toEqual(
      Array.from({ length: WRITERS * APPENDS_PER_WRITER }, (_, index) => index + 1)
    );
    const expectedDirs = new Set<string>();
    for (let writer = 0; writer < WRITERS; writer += 1) {
      for (let i = 0; i < APPENDS_PER_WRITER; i += 1) {
        expectedDirs.add(resolveDirectoryKey(`/work/concurrent/w${writer}-${i}`));
      }
    }
    expect(new Set(log.entries.map((entry) => entry.dir))).toEqual(expectedDirs);
    // Each launch's own decision is the one that resolves for its directory.
    expect(resolveDirectoryTrust({ workspaceRoot: "/work/concurrent/w0-0", env }).decision).toBe("trusted");
    expect(resolveDirectoryTrust({ workspaceRoot: "/work/concurrent/w0-1", env }).decision).toBe("reduced");

    // Permissions survive the lock: 0600 store + key, 0700 store directory.
    expect(statSync(directoryTrustStorePath(env)).mode & 0o777).toBe(0o600);
    expect(statSync(directoryTrustKeyPath(env)).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(directoryTrustStorePath(env))).mode & 0o777).toBe(0o700);
    // Nothing left behind: no lock file, no temp file, no quarantined copy.
    const leftovers = readdirSync(path.dirname(directoryTrustStorePath(env))).filter((name) => name !== "decisions.json");
    expect(leftovers).toEqual([]);
    expect(readdirSync(home).filter((name) => name.includes(".tmp-") || name.endsWith(".lock"))).toEqual([]);
  }, 60_000);

  it("a writer KILLED while holding the lock does not wedge the next launch", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-trust-killed-home-"));
    const work = mkdtempSync(path.join(tmpdir(), "omega-trust-killed-script-"));
    scratch.push(home, work);
    const env = { OMEGA_HOME: home };
    const lockFile = `${directoryTrustStorePath(env)}.lock`;
    mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
    const script = path.join(work, "holder.mjs");
    // Takes the store's lock and never lets go — until SIGKILL, which runs no cleanup at all.
    writeFileSync(script, `
const { withFileLock } = await import(process.env.F29_LOCK_MODULE);
withFileLock(process.env.F29_LOCK_FILE, () => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });
`);
    const holder = spawn(process.execPath, ["--import", "tsx", script], {
      cwd: PACKAGE_ROOT,
      env: { ...process.env, F29_LOCK_MODULE: LOCK_MODULE, F29_LOCK_FILE: lockFile },
      stdio: "ignore"
    });
    const exited = new Promise<void>((resolve) => holder.on("close", () => resolve()));
    const deadline = Date.now() + 20_000;
    // Wait for the holder's owner record, so recovery is judged on its (dead) pid, not on age.
    const holding = (): boolean => existsSync(lockFile) && readFileSync(lockFile, "utf8").includes("\"pid\"");
    while (!holding() && Date.now() < deadline) await new Promise((resolve) => setImmediate(resolve));
    expect(holding()).toBe(true);
    holder.kill("SIGKILL");
    await exited;
    expect(existsSync(lockFile)).toBe(true); // the dead writer's lock is still on disk

    const started = Date.now();
    const out = recordDirectoryTrustDecision({ workspaceRoot: "/work/after-crash", decision: "reduced", sessionId: "next", env });
    expect(Date.now() - started).toBeLessThan(2_000); // recovered from the dead pid, not waited out
    expect(out.entry.seq).toBe(1);
    expect(loadDirectoryTrustLog(env)).toMatchObject({ chainOk: true });
    expect(existsSync(lockFile)).toBe(false);
  }, 60_000);
});
