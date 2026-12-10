/**
 * F29 — the store lock is bounded, recovers what dead writers leave behind, and never evicts a live
 * holder. Cross-process contention itself is exercised in directory-trust-concurrency.test.ts; this
 * file pins each branch of the lock in isolation.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FileLockTimeoutError, withFileLock } from "./directory-trust-lock.js";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lockPath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-trust-lock-"));
  scratch.push(dir);
  return path.join(dir, "decisions.json.lock");
}

function writeOwner(file: string, owner: { pid: number; host?: string; token?: string }): string {
  const raw = `${JSON.stringify({ pid: owner.pid, host: owner.host ?? hostname(), token: owner.token ?? "someone-else", at: new Date().toISOString() })}\n`;
  writeFileSync(file, raw, { mode: 0o600 });
  return raw;
}

function ageBy(file: string, ms: number): void {
  const then = new Date(Date.now() - ms);
  utimesSync(file, then, then);
}

/** The pid of a process that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  return child.pid as number;
}

describe("withFileLock", () => {
  it("runs the critical section, returns its value, and leaves no lock behind", () => {
    const file = lockPath();
    const value = withFileLock(file, () => {
      expect(existsSync(file)).toBe(true);
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pid: process.pid, host: hostname() });
      return 42;
    });
    expect(value).toBe(42);
    expect(existsSync(file)).toBe(false);
  });

  it("releases the lock when the critical section throws", () => {
    const file = lockPath();
    expect(() => withFileLock(file, () => { throw new Error("boom"); })).toThrow("boom");
    expect(existsSync(file)).toBe(false);
  });

  it("gives up after its budget while a LIVE holder keeps the lock — and does not evict it", () => {
    const file = lockPath();
    const raw = writeOwner(file, { pid: process.pid });
    let ran = false;
    const started = Date.now();
    expect(() => withFileLock(file, () => { ran = true; }, { timeoutMs: 150, staleMs: 60_000 }))
      .toThrow(FileLockTimeoutError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(ran).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(raw);
  });

  it("recovers a lock whose holder is dead on this host, at once", () => {
    const file = lockPath();
    writeOwner(file, { pid: deadPid() });
    const started = Date.now();
    expect(withFileLock(file, () => "ran", { timeoutMs: 2_000, staleMs: 60_000 })).toBe("ran");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(existsSync(file)).toBe(false);
  });

  it("recovers a lock older than staleMs even when its pid is alive (recycled pid, wedged holder)", () => {
    const file = lockPath();
    writeOwner(file, { pid: process.pid });
    ageBy(file, 10_000);
    expect(withFileLock(file, () => "ran", { timeoutMs: 1_000, staleMs: 5_000 })).toBe("ran");
  });

  it("judges another host's lock by age alone", () => {
    const fresh = lockPath();
    writeOwner(fresh, { pid: 1, host: "some-other-host" });
    expect(() => withFileLock(fresh, () => "ran", { timeoutMs: 100, staleMs: 60_000 })).toThrow(FileLockTimeoutError);

    const old = lockPath();
    writeOwner(old, { pid: 1, host: "some-other-host" });
    ageBy(old, 120_000);
    expect(withFileLock(old, () => "ran", { timeoutMs: 1_000, staleMs: 60_000 })).toBe("ran");
  });

  it("recovers an unreadable lock (a holder that died between create and write)", () => {
    const file = lockPath();
    writeFileSync(file, "");
    ageBy(file, 5_000);
    expect(withFileLock(file, () => "ran", { timeoutMs: 1_000 })).toBe("ran");
  });

  it("breaks a stale lock through the breaker file and leaves neither behind", () => {
    const file = lockPath();
    writeOwner(file, { pid: deadPid() });
    expect(withFileLock(file, () => "ran", { timeoutMs: 2_000 })).toBe("ran");
    expect(existsSync(file)).toBe(false);
    expect(existsSync(`${file}.break`)).toBe(false);
  });

  it("defers to a breaker at work, and recovers a breaker that died mid-break", () => {
    const file = lockPath();
    writeOwner(file, { pid: deadPid() });
    // Another process is breaking this lock right now: this one must not break it too.
    writeFileSync(`${file}.break`, "12345\n");
    expect(() => withFileLock(file, () => "ran", { timeoutMs: 200 })).toThrow(FileLockTimeoutError);
    expect(existsSync(file)).toBe(true);
    // That breaker died: its file goes stale and the lock is recovered.
    ageBy(`${file}.break`, 5_000);
    expect(withFileLock(file, () => "ran", { timeoutMs: 2_000 })).toBe("ran");
    expect(existsSync(`${file}.break`)).toBe(false);
  });

  it("throws a non-contention error at once instead of waiting it out", () => {
    const file = path.join(lockPath(), "missing-dir", "decisions.json.lock");
    const started = Date.now();
    expect(() => withFileLock(file, () => "ran", { timeoutMs: 5_000 })).toThrow(/ENOENT/);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("backs off (does not spin a core) at a lock path it cannot read, e.g. a directory", () => {
    const file = lockPath();
    mkdirSync(file);
    const cpuBefore = process.cpuUsage();
    expect(() => withFileLock(file, () => "ran", { timeoutMs: 400 })).toThrow(FileLockTimeoutError);
    const cpu = process.cpuUsage(cpuBefore);
    // A busy retry burns the whole 400 ms budget on CPU; a backed-off wait sleeps through most of it.
    expect((cpu.user + cpu.system) / 1_000).toBeLessThan(150);
  });
});
