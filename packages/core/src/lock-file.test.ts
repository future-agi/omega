import { describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLockFile,
  lockOwnerIsGone,
  lockOwnerRecord,
  processIsAlive,
  readLockFile,
  releaseLockFile,
  removeStaleLockFile,
  takeoverMarkerPath
} from "./lock-file.js";

const dir = () => mkdtempSync(join(tmpdir(), "el-lock-"));

describe("lock-file", () => {
  it("create is exclusive, readLockFile returns the owner record, release only removes your own", () => {
    const p = join(dir(), "l.lock");
    const mine = lockOwnerRecord({ purpose: "a" });
    expect(createLockFile(p, mine)).toBe(true);
    expect(createLockFile(p, lockOwnerRecord())).toBe(false);
    expect(readLockFile(p)).toBe(mine);
    releaseLockFile(p, lockOwnerRecord()); // someone else's record: kept
    expect(existsSync(p)).toBe(true);
    releaseLockFile(p, mine);
    expect(existsSync(p)).toBe(false);
    expect(readLockFile(p)).toBeUndefined();
  });
  it("lockOwnerIsGone: a dead pid is gone, a live foreign pid is not, junk content names no owner", () => {
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    const deadPid = Number(dead.stdout);
    expect(processIsAlive(deadPid)).toBe(false);
    expect(lockOwnerIsGone(JSON.stringify({ pid: deadPid, token: "x" }))).toBe(true);
    expect(lockOwnerIsGone(JSON.stringify({ pid: process.ppid }))).toBe(false);
    expect(lockOwnerIsGone("not json")).toBeUndefined();
    const held = lockOwnerRecord();
    const hp = join(dir(), "h.lock");
    createLockFile(hp, held);
    expect(lockOwnerIsGone(held)).toBe(false); // a token this process holds
    releaseLockFile(hp, held);
    expect(lockOwnerIsGone(held)).toBe(true); // same pid, token no longer held: an earlier holder's leftover
    expect(processIsAlive(-1)).toBe(false);
  });
  it("a lock left by a killed process is taken over exactly once, leaving no marker behind", () => {
    const d = dir();
    const p = join(d, "l.lock");
    const stale = JSON.stringify({ pid: 2_000_000_000, token: "gone" });
    writeFileSync(p, stale);
    expect(lockOwnerIsGone(stale)).toBe(true);
    expect(removeStaleLockFile(p, stale)).toBe("removed");
    expect(removeStaleLockFile(p, stale)).toBe("removed"); // already gone is also fine
    writeFileSync(p, "someone else took it");
    expect(removeStaleLockFile(p, stale)).toBe("changed");
    expect(readLockFile(p)).toBe("someone else took it");
    expect(readdirSync(d).filter((f) => f.includes("takeover"))).toEqual([]);
    expect(takeoverMarkerPath(p, stale)).toMatch(/\.takeover-[0-9a-f]{16}$/);
  });
  it.skipIf(process.platform === "win32")("a lock that cannot be written, as on a full disk, leaves no file behind", () => {
    const d = dir();
    const lib = new URL("../dist/lock-file.js", import.meta.url).href;
    const script = `import { createLockFile } from ${JSON.stringify(lib)};
try { createLockFile(process.argv[1], "x".repeat(100)); } catch (error) { process.stdout.write(error.code); }`;
    // No file this process writes may hold a byte: the file is made, and the write into it fails.
    const tried = spawnSync("sh", ["-c", 'ulimit -f 0; exec "$@"', "sh", process.execPath, "--input-type=module", "-e", script, join(d, "l.lock")], { encoding: "utf8" });
    expect(tried.stdout).toBe("EFBIG");
    expect(readdirSync(d)).toEqual([]);
  });
  it("8 real processes contending on one lock never overlap in the critical section", async () => {
    const d = dir();
    const lib = new URL("../dist/lock-file.js", import.meta.url).href;
    const script = join(d, "w.mjs");
    writeFileSync(script, `import { createLockFile, lockOwnerRecord, releaseLockFile } from ${JSON.stringify(lib)};
import { appendFileSync } from "node:fs";
const [lock, log] = process.argv.slice(2);
for (let i = 0; i < 20; i++) {
  const mine = lockOwnerRecord();
  while (!createLockFile(lock, mine)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  appendFileSync(log, "in " + process.pid + "\\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
  appendFileSync(log, "out " + process.pid + "\\n");
  releaseLockFile(lock, mine);
}`);
    const lock = join(d, "x.lock");
    const log = join(d, "log.txt");
    await Promise.all(Array.from({ length: 8 }, () => new Promise<void>((res, rej) => { const c = spawn(process.execPath, [script, lock, log], { stdio: "ignore" }); c.on("close", (code) => (code === 0 ? res() : rej(new Error(`exit ${code}`)))); })));
    const lines = (await import("node:fs")).readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toHaveLength(8 * 20 * 2);
    for (let i = 0; i < lines.length; i += 2) {
      const [a, pa] = lines[i]!.split(" ");
      const [b, pb] = lines[i + 1]!.split(" ");
      expect([a, b]).toEqual(["in", "out"]);
      expect(pb).toBe(pa);
    }
    expect(existsSync(lock)).toBe(false);
  }, 60_000);
});
