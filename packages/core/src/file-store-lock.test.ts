import { spawn } from "node:child_process";
import { access, appendFile, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withFileStoreLock } from "./file-store-lock.js";

const exists = (target: string) => access(target).then(() => true, () => false);
const HOOKS = Symbol.for("omega.fileStoreLock.hooks");
const setHooks = (hooks: Record<string, () => Promise<void>> | undefined) => { (globalThis as Record<symbol, unknown>)[HOOKS] = hooks; };

describe("withFileStoreLock across processes", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-fsl-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("waits while another owner holds the lock directory, then runs", async () => {
    const file = path.join(dir, "store.json");
    // A live owner (this process) holds the directory lock, as another process would.
    await mkdir(`${file}.lock`);
    await writeFile(path.join(`${file}.lock`, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString(), storePath: file }));
    let ran = false;
    const pending = withFileStoreLock(file, "test", async () => { ran = true; });
    await new Promise((r) => setTimeout(r, 150));
    expect(ran).toBe(false);
    await rm(`${file}.lock`, { recursive: true, force: true });
    await pending;
    expect(ran).toBe(true);
  });

  it("two real processes appending under the lock lose no write", async () => {
    const file = path.join(dir, "log.txt");
    const lockUrl = new URL("./file-store-lock.ts", import.meta.url);
    const lockModule = fileURLToPath(lockUrl);
    const script = `
      const { withFileStoreLock } = await import(${JSON.stringify(lockModule)});
      const fs = await import("node:fs/promises");
      const [file, tag, n] = process.argv.slice(1);
      for (let i = 0; i < Number(n); i++) {
        await withFileStoreLock(file, "child", async () => {
          let cur = ""; try { cur = await fs.readFile(file, "utf8"); } catch {}
          await new Promise((r) => setTimeout(r, 2));
          await fs.writeFile(file, cur + tag + i + "\\n");
        });
      }`;
    const run = (tag: string) => new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, file, tag, "15"], { cwd: path.dirname(lockModule), stdio: "pipe" });
      let err = "";
      child.stderr.on("data", (d) => { err += String(d); });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(0) : reject(new Error(`child ${tag} exited ${code}: ${err.slice(0, 400)}`))));
    });
    await Promise.all([run("a"), run("b")]);
    const lines = (await readFile(file, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(30);
    expect(new Set(lines).size).toBe(30);
  }, 60_000);
});

describe("withFileStoreLock owner rules", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-fsl-")); });
  afterEach(async () => { setHooks(undefined); await rm(dir, { recursive: true, force: true }); });

  it("leaves an ownerless lock directory from an older build alone until the long threshold", async () => {
    const file = path.join(dir, "store.json");
    const lock = `${file}.lock`;
    await mkdir(lock);
    const old = new Date(Date.now() - 3_000);
    await utimes(lock, old, old);
    let ran = false;
    const pending = withFileStoreLock(file, "test", async () => { ran = true; });
    await new Promise((r) => setTimeout(r, 400));
    expect(ran, "a 3 s old ownerless directory may belong to a live holder that is slow to write its owner record").toBe(false);
    await rm(lock, { recursive: true, force: true });
    await pending;
    expect(ran).toBe(true);
  });

  it("reclaims an ownerless lock directory once it is older than the long threshold", async () => {
    const file = path.join(dir, "store.json");
    const lock = `${file}.lock`;
    await mkdir(lock);
    const old = new Date(Date.now() - 31_000);
    await utimes(lock, old, old);
    let ran = false;
    await withFileStoreLock(file, "test", async () => { ran = true; });
    expect(ran).toBe(true);
  });

  it("reclaims a lock whose owner process is gone at once", async () => {
    const file = path.join(dir, "store.json");
    const lock = `${file}.lock`;
    await mkdir(lock);
    await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: 2 ** 22 + 12345, token: "gone", createdAt: new Date().toISOString(), storePath: file }));
    let ran = false;
    await withFileStoreLock(file, "test", async () => { ran = true; });
    expect(ran).toBe(true);
  });

  it("does not remove a successor's lock when its own was already taken from it", async () => {
    const file = path.join(dir, "store.json");
    const lock = `${file}.lock`;
    await withFileStoreLock(file, "test", async () => {
      // Another process judged this lock stale, took it and now holds its own.
      await rm(lock, { recursive: true, force: true });
      await mkdir(lock);
      await writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "successor", createdAt: new Date().toISOString(), storePath: file }));
    });
    expect(await exists(lock), "the successor still holds its lock").toBe(true);
    expect(JSON.parse(await readFile(path.join(lock, "owner.json"), "utf8")).token).toBe("successor");
  });

  it("shows no lock directory without an owner record, however long its holder stalls", async () => {
    const file = path.join(dir, "store.json");
    const lock = `${file}.lock`;
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    let atStall!: () => void;
    const reached = new Promise<void>((resolve) => { atStall = resolve; });
    setHooks({ beforeTake: async () => { atStall(); await stalled; } });
    const log = path.join(dir, "log.txt");
    const first = withFileStoreLock(file, "test", async () => { await appendFile(log, "first in\n"); await new Promise((r) => setTimeout(r, 20)); await appendFile(log, "first out\n"); });
    await reached;
    // The first holder stalls for as long as the test likes (3 s or 25 s make no difference to what it shows on disk).
    expect(await exists(lock) ? await readdir(lock) : ["no lock directory"]).toEqual(["no lock directory"]);
    // Another process takes the lock and finishes while the first one is stalled; the first one then waits its turn instead of overlapping.
    const lockModule = fileURLToPath(new URL("./file-store-lock.ts", import.meta.url));
    const script = `
      const { withFileStoreLock } = await import(${JSON.stringify(lockModule)});
      const fs = await import("node:fs/promises");
      await withFileStoreLock(process.argv[1], "child", async () => { await fs.appendFile(process.argv[2], "second\\n"); });`;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, file, log], { cwd: path.dirname(lockModule), stdio: "pipe" });
      let err = "";
      child.stderr.on("data", (d) => { err += String(d); });
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${err.slice(0, 400)}`))));
    });
    release();
    await first;
    expect((await readFile(log, "utf8")).trim().split("\n")).toEqual(["second", "first in", "first out"]);
  }, 30_000);

  it("gives eight real processes under fsync load no overlapping critical sections", async () => {
    const file = path.join(dir, "store.json");
    const log = path.join(dir, "log.txt");
    const lockModule = fileURLToPath(new URL("./file-store-lock.ts", import.meta.url));
    const script = `
      const { withFileStoreLock } = await import(${JSON.stringify(lockModule)});
      const fs = await import("node:fs/promises");
      const [file, log, tag, n] = process.argv.slice(1);
      for (let i = 0; i < Number(n); i++) {
        await withFileStoreLock(file, "child", async () => {
          await fs.appendFile(log, "in " + tag + "\\n");
          await fs.writeFile(file + "." + tag, Buffer.alloc(256 * 1024, i));
          await new Promise((r) => setTimeout(r, 3));
          await fs.appendFile(log, "out " + tag + "\\n");
        });
      }`;
    const run = (tag: string) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, file, log, tag, "12"], { cwd: path.dirname(lockModule), stdio: "pipe" });
      let err = "";
      child.stderr.on("data", (d) => { err += String(d); });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child ${tag} exited ${code}: ${err.slice(0, 400)}`))));
    });
    const load = (async () => { for (let i = 0; i < 40; i += 1) await writeFile(path.join(dir, `noise-${i % 4}`), Buffer.alloc(4 * 1024 * 1024, i)); })();
    await Promise.all([...Array.from({ length: 8 }, (_, i) => run(`p${i}`)), load]);
    const lines = (await readFile(log, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(8 * 12 * 2);
    for (let i = 0; i < lines.length; i += 2) {
      const [inWord, tag] = lines[i]!.split(" ");
      expect([inWord, `${lines[i + 1]}`], `section ${i / 2}`).toEqual(["in", `out ${tag}`]);
    }
  }, 120_000);

  it("handles 25 concurrent processes without lock timeouts or lost writes", async () => {
    const file = path.join(dir, "store-25.json");
    const log = path.join(dir, "log-25.txt");
    const lockModule = fileURLToPath(new URL("./file-store-lock.ts", import.meta.url));
    const script = `
      const { withFileStoreLock } = await import(${JSON.stringify(lockModule)});
      const fs = await import("node:fs/promises");
      const [file, log, tag, n] = process.argv.slice(1);
      for (let i = 0; i < Number(n); i++) {
        await withFileStoreLock(file, "child-25", async () => {
          await fs.appendFile(log, tag + ":" + i + "\\n");
        });
      }`;
    const run = (tag: string) => new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, file, log, tag, "6"], { cwd: path.dirname(lockModule), stdio: "pipe" });
      let err = "";
      child.stderr.on("data", (d) => { err += String(d); });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`child ${tag} exited ${code}: ${err.slice(0, 400)}`))));
    });
    await Promise.all(Array.from({ length: 25 }, (_, i) => run(`w${i}`)));
    const lines = (await readFile(log, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(25 * 6);
    expect(new Set(lines).size).toBe(25 * 6);
    expect(await exists(`${file}.lock`)).toBe(false);
  }, 120_000);
});
