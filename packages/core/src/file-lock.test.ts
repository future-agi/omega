// withFileLock: when a lock left behind is taken over at once, and when it is waited for.
//
// A lock is abandoned when its process is gone, when it is older than `staleMs`, or when it names this
// process's pid with a token this process does not hold: a restarted container's node gets the pid of
// the one that crashed, so "that pid is running" says nothing about the lock's owner.

import { spawn } from "node:child_process";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { withFileLock } from "./file-lock.js";
import { takeoverMarkerPath } from "./lock-file.js";

const tmpDirs: string[] = [];
function lockIn(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-file-lock-"));
  tmpDirs.push(dir);
  return path.join(dir, "store.json.lock");
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

describe("withFileLock", () => {
  it("takes over at once a fresh lock that names this pid with a token this process does not hold", async () => {
    const lockPath = lockIn();
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "crashed-run", at: new Date().toISOString() }));
    await expect(withFileLock(lockPath, async () => "ran", { timeoutMs: 500, staleMs: 60_000 })).resolves.toBe("ran");
  });

  it("waits for a lock this process holds, and runs once it is released", async () => {
    const lockPath = lockIn();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const first = withFileLock(lockPath, async () => { entered(); await held; return "first"; });
    await inside;
    const holder = readFileSync(lockPath, "utf8");
    await expect(withFileLock(lockPath, async () => "second", { timeoutMs: 150, staleMs: 60_000 })).rejects.toThrow(/Timed out/);
    expect(readFileSync(lockPath, "utf8")).toBe(holder);
    release();
    await expect(first).resolves.toBe("first");
    await expect(withFileLock(lockPath, async () => "second", { timeoutMs: 500 })).resolves.toBe("second");
  });

  it("takes over a lock whose takeover was interrupted, leaving its marker behind", async () => {
    const lockPath = lockIn();
    const stale = JSON.stringify({ pid: 2 ** 22 + 12345, token: "crashed", at: new Date().toISOString() });
    writeFileSync(lockPath, stale);
    writeFileSync(takeoverMarkerPath(lockPath, stale), JSON.stringify({ pid: 2 ** 22 + 12346, token: "killed-mid-takeover" }));
    await expect(withFileLock(lockPath, async () => "ran", { timeoutMs: 500, staleMs: 60_000 })).resolves.toBe("ran");
    expect(readdirSync(path.dirname(lockPath))).toEqual([]);
  });

  it("waits for a lock that another live process holds", async () => {
    const lockPath = lockIn();
    // The parent of this test process is running and is not this process.
    writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, token: "parent", at: new Date().toISOString() }));
    await expect(withFileLock(lockPath, async () => "ran", { timeoutMs: 150, staleMs: 60_000 })).rejects.toThrow(/Timed out/);
  });

  it("stops a wait at once when its signal aborts, clears its poll timer, and never acquires the lock later", async () => {
    const lockPath = lockIn();
    const holder = JSON.stringify({ pid: process.ppid, token: "parent", at: new Date().toISOString() });
    writeFileSync(lockPath, holder);
    const stop = new AbortController();
    const reason = new Error("stop waiting");
    let ran = false;
    const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
    const before = timers();
    const waiting = withFileLock(lockPath, async () => { ran = true; return "ran"; }, { timeoutMs: 10_000, staleMs: 60_000, signal: stop.signal });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const started = Date.now();
    stop.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    expect(Date.now() - started).toBeLessThan(50);
    expect(timers()).toBeLessThanOrEqual(before);
    // The holder releases: the abandoned wait must not take the lock or run the operation.
    rmSync(lockPath);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(ran).toBe(false);
    expect(readdirSync(path.dirname(lockPath))).toEqual([]);
  });

  it("refuses an already aborted signal before touching the lock", async () => {
    const lockPath = lockIn();
    const stop = new AbortController(); stop.abort(new Error("already"));
    await expect(withFileLock(lockPath, async () => "ran", { signal: stop.signal })).rejects.toThrow("already");
    expect(readdirSync(path.dirname(lockPath))).toEqual([]);
  });

  it("waits on a lock path that exists but reads as missing (a dangling symlink) instead of spinning: the deadline and an abort still settle", { timeout: 30_000 }, async () => {
    const lockPath = lockIn();
    const dir = path.dirname(lockPath);
    symlinkSync(path.join(dir, "missing-target"), lockPath);
    // A spinning wait never yields, so it runs in a child process built from the current source, killed if it hangs.
    const bundle = path.join(dir, "file-lock.mjs");
    const vitest = createRequire(import.meta.url).resolve("vitest");
    const { buildSync } = createRequire(createRequire(vitest).resolve("vite"))("esbuild") as typeof import("esbuild");
    buildSync({ entryPoints: [fileURLToPath(new URL("./file-lock.ts", import.meta.url))], outfile: bundle, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
    const script = `
      import { withFileLock } from ${JSON.stringify(pathToFileURL(bundle).href)};
      const lockPath = process.argv[1], out = {};
      let t = Date.now();
      try { await withFileLock(lockPath, async () => "ran", { timeoutMs: 300 }); out.timeout = "ran"; } catch (error) { out.timeout = error.message; }
      out.timeoutMs = Date.now() - t;
      const stop = new AbortController(); setTimeout(() => stop.abort(new Error("stop waiting")), 200);
      t = Date.now();
      try { await withFileLock(lockPath, async () => "ran", { timeoutMs: 10000, signal: stop.signal }); out.abort = "ran"; } catch (error) { out.abort = error.message; }
      out.abortMs = Date.now() - t;
      process.stdout.write(JSON.stringify(out));
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, lockPath], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    const killer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    const exit = await new Promise<number | string | null>((resolve) => child.on("exit", (code, signal) => resolve(code ?? signal)));
    clearTimeout(killer);
    expect(exit).toBe(0);
    const out = JSON.parse(stdout) as { timeout: string; timeoutMs: number; abort: string; abortMs: number };
    expect(out.timeout).toMatch(/^Timed out after 300ms/);
    expect(out.timeoutMs).toBeLessThan(3_000);
    expect(out.abort).toBe("stop waiting");
    expect(out.abortMs).toBeLessThan(2_000);
    expect(lstatSync(lockPath).isSymbolicLink()).toBe(true);
  });
});
