/** Records saved at the same time share one write of the file: who is told what, in which order they lie there, and what a killed process leaves. */
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { lutimesSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryPutsFor } from "./stores/memory-put-many.js";
import { SharedMemoryPuts } from "./stores/memory-shared-puts.js";
import { FileMemoryStore } from "./stores/memory.js";

let dir = "";
let file = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omega-shared-puts-"));
  file = join(dir, "memory.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const note = (content: string) => ({
  scope: "global" as const,
  kind: "semantic" as const,
  content,
  tags: [],
  importance: 0.5,
});
/** Records of one call in the store's one-save form. */
const putMany = async (store: FileMemoryStore, records: readonly ReturnType<typeof note>[]) => {
  const saved = await memoryPutsFor(store, Math.max(records.length, 1)).putMany?.(records);
  if (saved === undefined) throw new Error("the store has no one-save form");
  return saved;
};
const names = (count: number, of = "record"): string[] =>
  Array.from({ length: count }, (_, index) => `${of} ${String(index).padStart(3, "0")}`);
const onDisk = async () => (await new FileMemoryStore(file).list()).map((one) => one.content);
const writesOf = (store: FileMemoryStore): number =>
  (store as unknown as { publications: number }).publications;

describe("the time of a record", () => {
  const at = Date.parse("2026-03-01T10:00:00.000Z");
  const HOUR = 60 * 60 * 1000;
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"], now: at }));
  afterEach(() => vi.useRealTimers());
  const times = (records: readonly { readonly createdAt: string }[]) =>
    records.map((record) => Date.parse(record.createdAt) - at);
  it("is later than that of the one before it, also in one millisecond and after the clock was set back", async () => {
    const store = new FileMemoryStore(file);
    const put = (name: string) => store.put(note(name));
    const saved = await Promise.all(names(3).map(put));
    saved.push(await store.put(note("with options"), { lockTimeoutMs: 5_000 }));
    vi.setSystemTime(at - HOUR);
    saved.push(await put("set back"));
    vi.setSystemTime(at + HOUR);
    saved.push(await put("goes on"));
    expect(times(saved)).toEqual([0, 1, 2, 3, 4, HOUR]);
    expect(saved.every((record) => record.updatedAt === record.createdAt)).toBe(true);
    const listed = await new FileMemoryStore(file).list();
    expect(listed).toEqual(saved);
    const newestFirst = [...listed].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    expect(newestFirst).toEqual([...saved].reverse());
  });
  it("is one time for all records of one call, so a long document does not end ahead of the clock", async () => {
    const store = new FileMemoryStore(file);
    const chunks = await putMany(store, names(300, "chunk").map(note));
    const after = await store.put(note("after"));
    expect(new Set(times(chunks))).toEqual(new Set([0]));
    expect(chunks.every((record) => record.updatedAt === record.createdAt)).toBe(true);
    expect(times([after])).toEqual([1]);
    expect(await onDisk()).toEqual([...names(300, "chunk"), "after"]);
    expect(await putMany(store, [])).toEqual([]);
  });
  it("is that of the clock when it was set back by more than a day", async () => {
    const store = new FileMemoryStore(file);
    const saved = [await store.put(note("before"))];
    vi.setSystemTime(at - 25 * HOUR);
    saved.push(await store.put(note("after")));
    expect(times(saved)).toEqual([0, -25 * HOUR]);
  });
});
it("each record is written as the call that put it, also when a write that held it fails", async () => {
  const caller = new AsyncLocalStorage<string>();
  const seen: string[] = [];
  let fails = true;
  const puts = new SharedMemoryPuts(async (apply) => {
    seen.push(`write of ${caller.getStore()}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
    apply();
    if (fails) {
      fails = false;
      throw new Error("the disk is full");
    }
  }, 1_000);
  const put = (name: string) =>
    caller.run(name, () =>
      puts.put(async () => (again) => {
        seen.push(`${name} as ${caller.getStore()}${again ? " again" : ""}`);
      }),
    );
  await Promise.all([put("a"), put("b")]);
  expect(seen).toEqual([
    "write of a",
    "a as a",
    "b as b",
    "write of a",
    "a as a again",
    "write of b",
    "b as b again",
  ]);
  seen.length = 0;
  const one = put("c");
  await new Promise((resolve) => setImmediate(resolve));
  await Promise.all([one, put("d"), put("e")]);
  expect(seen.filter((line) => !line.startsWith("write"))).toEqual(["c as c", "d as d", "e as e"]);
});
describe("records put at the same time in one store", () => {
  it("share a write, lie in the order of the calls, and are on disk when their put returns", async () => {
    const store = new FileMemoryStore(file);
    const all = names(40);
    const late: string[] = [];
    await Promise.all(
      all.map(async (name) => {
        await store.put(note(name));
        if (!(await onDisk()).includes(name)) late.push(name);
      }),
    );
    expect(late).toEqual([]);
    expect(await onDisk()).toEqual(all);
    const log = await new FileMemoryStore(file).listOperations();
    expect(log.map((entry) => (entry.after as { content?: string }).content)).toEqual(all);
    expect(writesOf(store)).toBeLessThanOrEqual(3);
  });
  it("are each written by themselves when they come one after the other", async () => {
    const store = new FileMemoryStore(file);
    for (const name of names(3)) await store.put(note(name));
    expect(writesOf(store)).toBe(3);
    expect(await onDisk()).toEqual(names(3));
  });
  it("keep the write options of the one that has some", async () => {
    const store = new FileMemoryStore(file);
    const stopped = store.put(note("stopped"), { signal: AbortSignal.abort() });
    const saved = store.put(note("saved"));
    await expect(stopped).rejects.toMatchObject({ code: "MEMORY_LOCK_WAIT_ABORTED" });
    await saved;
    expect(await onDisk()).toEqual(["saved"]);
  });
  it("do not take one another down: a record that cannot be written is refused alone", async () => {
    const store = new FileMemoryStore(file);
    const flush = (store as unknown as { recordOperation: (...given: unknown[]) => void })
      .recordOperation;
    vi.spyOn(
      store as unknown as { recordOperation: (...given: unknown[]) => void },
      "recordOperation",
    ).mockImplementation(function (this: unknown, ...given: unknown[]) {
      if (JSON.stringify(given).includes("record 002")) throw new Error("not this one");
      return flush.apply(this, given);
    });
    const told = await Promise.allSettled(names(5).map((name) => store.put(note(name))));
    expect(told.map((one) => one.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
      "fulfilled",
      "fulfilled",
    ]);
    expect(await onDisk()).toEqual(names(5).filter((name) => name !== "record 002"));
  });
  it("keep the newest of each owner when the write also removes the oldest", async () => {
    const store = new FileMemoryStore(file, { automaticRecordLimit: 2 });
    const turn = (ownerId: string, content: string) => ({
      ...note(content),
      scope: "session" as const,
      sessionId: "s",
      kind: "episodic" as const,
      ownerId,
      tags: ["conversation"],
      importance: 0.3,
      metadata: { runId: "r", role: "user" },
    });
    await Promise.all(
      ["a1", "b1", "a2", "b2", "a3", "b3"].map((name) => store.put(turn(name[0]!, name))),
    );
    const left = await onDisk();
    expect(left).toContain("a3");
    expect(left).toContain("b3");
    expect(new Set(left).size).toBe(left.length);
  });
});

describe("several records in one write (memory-put-many.ts) beside single ones", () => {
  it("lie in the order of the calls, each call with a later time than the one before it", async () => {
    const store = new FileMemoryStore(file);
    const [first, batch, last] = await Promise.all([
      store.put(note("first")),
      putMany(store, [note("chunk 1"), note("chunk 2")]),
      store.put(note("last")),
    ]);
    expect(await onDisk()).toEqual(["first", "chunk 1", "chunk 2", "last"]);
    expect(batch[1]!.createdAt).toBe(batch[0]!.createdAt);
    const times = [first, batch[0]!, last].map((record) => Date.parse(record.createdAt));
    expect(times.every((time, index) => index === 0 || time > times[index - 1]!)).toBe(true);
    expect(writesOf(store)).toBeLessThanOrEqual(2);
  });
  it("are stored once when a write that held them failed after the file was replaced", async () => {
    const store = new FileMemoryStore(file);
    const inner = store as unknown as { flush: (...given: unknown[]) => Promise<void> };
    const flush = inner.flush.bind(store);
    let failed = false;
    inner.flush = async (...given) => {
      const before = (await onDisk()).length;
      await flush(...given);
      if (failed || (await onDisk()).length - before <= 2) return;
      failed = true; // this write held the batch and at least one other record
      throw new Error("after the write");
    };
    const [, batch] = await Promise.all([
      store.put(note("first")),
      putMany(store, [note("chunk 1"), note("chunk 2")]),
      store.put(note("last")),
    ]);
    expect(failed).toBe(true);
    expect(batch.map((record) => record.content)).toEqual(["chunk 1", "chunk 2"]);
    expect(await onDisk()).toEqual(["first", "chunk 1", "chunk 2", "last"]);
  });
});

describe("who is told what", () => {
  const change = (into: string[], name: string) => async () => (again: boolean) => {
    if (!again || !into.includes(name)) into.push(name);
  };
  it("a write that fails for all is reported to every record in it", async () => {
    const puts = new SharedMemoryPuts(async (apply) => {
      apply();
      throw new Error("disk full");
    }, 1000);
    const told = await Promise.allSettled(names(3).map((name) => puts.put(change([], name))));
    expect(told.map((one) => (one as PromiseRejectedResult).reason?.message)).toEqual([
      "disk full",
      "disk full",
      "disk full",
    ]);
  });
  it("a write that failed after the file was replaced does not add a record twice", async () => {
    const saved: string[] = [];
    let calls = 0;
    const puts = new SharedMemoryPuts(async (apply) => {
      apply();
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (calls === 2) throw new Error("after the write"); // the first write holds one record, the second one the rest
    }, 1000);
    await Promise.all(names(4).map((name) => puts.put(change(saved, name))));
    expect(saved).toEqual(names(4));
    expect(calls).toBe(5);
  });
  it("a lock that is not free in time is reported to each when its own time is over", async () => {
    const waits: number[] = [];
    let free = false;
    const saved: string[] = [];
    const puts = new SharedMemoryPuts(async (apply, { lockTimeoutMs }) => {
      waits.push(lockTimeoutMs);
      if (!free) {
        await new Promise((resolve) => setTimeout(resolve, lockTimeoutMs));
        free = true;
        throw new Error("not in time");
      }
      apply();
    }, 40);
    const first = puts.put(change(saved, "first"));
    const second = puts.put(change(saved, "second"));
    await expect(first).rejects.toThrow("not in time");
    await second;
    expect(saved).toEqual(["second"]);
    expect(waits[1]).toBeLessThan(waits[0]!);
  });
  it("one that cannot be prepared does not stop the others", async () => {
    const saved: string[] = [];
    const puts = new SharedMemoryPuts(async (apply) => apply(), 1000);
    const bad = puts.put(async () => {
      throw new Error("unreadable");
    });
    const good = puts.put(change(saved, "good"));
    await expect(bad).rejects.toThrow("unreadable");
    await good;
    expect(saved).toEqual(["good"]);
  });
});

describe("other processes", () => {
  /** The current source as one module, for a child process. */
  function built(): string {
    const outfile = join(dir, "built", "stores.mjs");
    const { buildSync } = createRequire(createRequire(import.meta.url).resolve("vite"))(
      "esbuild",
    ) as typeof import("esbuild");
    buildSync({
      entryPoints: [join(process.cwd(), "src", "stores", "memory.ts")],
      outfile,
      bundle: true,
      platform: "node",
      format: "esm",
      logLevel: "silent",
      packages: "external",
    });
    return pathToFileURL(outfile).href;
  }
  /** Puts records four at a time, prints each name once its put returned, and kills itself at the file-system call `dieAt`. */
  const CHILD = `
    import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
    const [url, file, tag, count, dieAt] = process.argv.slice(1); let calls = 0, armed = false;
    const step = () => { if (armed && (calls += 1) === Number(dieAt)) process.kill(process.pid, "SIGKILL"); };
    for (const from of [fs, fs.promises]) for (const name of ["open", "openSync", "rename", "renameSync", "link", "linkSync", "unlink", "unlinkSync", "rm", "rmSync", "symlink", "symlinkSync", "write", "writeSync", "writeFile", "writeFileSync", "fsync", "fsyncSync", "mkdir", "mkdirSync", "rmdir", "rmdirSync"]) {
      const real = from[name]; if (typeof real === "function") from[name] = function (...given) { step(); return real.apply(this, given); }; }
    syncBuiltinESMExports();
    const { FileMemoryStore } = await import(url); const store = new FileMemoryStore(file); armed = true;
    for (let at = 0; at < Number(count); at += 4) await Promise.all([0, 1, 2, 3].map(async (more) => {
      const content = tag + " " + String(at + more).padStart(3, "0");
      await store.put({ scope: "global", kind: "semantic", content, tags: [], importance: 0.5 }); fs.writeSync(1, content + "\\n"); }));
    armed = false; fs.writeSync(1, "END " + calls + "\\n");`;
  function child(url: string, tag: string, count: number, dieAt = 0) {
    return new Promise<{ readonly told: string[]; readonly calls?: number }>((resolve, reject) => {
      const run = spawn(
        process.execPath,
        ["--input-type=module", "-e", CHILD, url, file, tag, String(count), String(dieAt)],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let out = "";
      let err = "";
      run.stdout.on("data", (part) => (out += part));
      run.stderr.on("data", (part) => (err += part));
      run.on("close", (code, signal) => {
        if (code !== 0 && signal !== "SIGKILL") return reject(new Error(err.slice(0, 600)));
        const lines = out.trim().split("\n").filter(Boolean);
        const end = lines.find((one) => one.startsWith("END "));
        resolve({
          told: lines.filter((one) => one !== end),
          ...(end === undefined ? {} : { calls: Number(end.slice(4)) }),
        });
      });
    });
  }
  it("two that write in one file at the same time lose nothing", { timeout: 120_000 }, async () => {
    const url = built();
    const [a, b] = await Promise.all([child(url, "a", 24), child(url, "b", 24)]);
    const all = [...names(24, "a"), ...names(24, "b")];
    expect([...a.told, ...b.told].sort()).toEqual(all);
    const saved = await onDisk();
    expect([...saved].sort()).toEqual(all);
    for (const tag of ["a", "b"])
      expect(saved.filter((one) => one.startsWith(tag))).toEqual(names(24, tag));
  });
  it.skipIf(process.platform === "win32")(
    "one that is killed at any step has lost no record it was told is saved, and the file goes on",
    { timeout: 300_000 },
    async () => {
      const url = built();
      const { calls } = await child(url, "whole", 8);
      expect(calls).toBeGreaterThan(10);
      const steps = Array.from({ length: calls! }, (_, index) => index + 1);
      for (const dieAt of steps) {
        for (const name of readdirSync(dir).filter((name) => name.startsWith("memory.json")))
          rmSync(join(dir, name), { recursive: true, force: true });
        const { told, calls: ended } = await child(url, "cut", 8, dieAt);
        const saved = await onDisk();
        for (const name of told) expect(saved, `killed at step ${dieAt}`).toContain(name);
        expect(saved, `killed at step ${dieAt}`).toEqual(names(8, "cut").slice(0, saved.length));
        if (ended !== undefined) break; // it needed fewer steps this time
        // A lock of a process that is gone is taken over when it is old enough; ten seconds a step would be long.
        for (const lock of readdirSync(dir).filter((name) => name.endsWith(".lock")))
          lutimesSync(join(dir, lock), 0, 0);
        await new FileMemoryStore(file).put(note("after"));
        expect(await onDisk()).toContain("after");
      }
    },
  );
});
