/**
 * PUBLISH AFTER FLUSH. A FileMemoryStore instance must never show its own readers (get/search/list) a
 * change that is not on disk: not while the write waits for the store lock, and not after the write
 * failed, timed out or was aborted. A failed write must also not come back later inside an unrelated
 * successful write. Measured at d4408c293, where `put` cached the record BEFORE its flush:
 *
 *   put pending on a held lock      -> list() and search() on the same instance returned the record
 *   put failed inside the lock      -> the record stayed cached, and the next put published it
 *   put given an abort signal       -> ignored; the wait ran to the 30 s lock timeout
 *
 * Real files and real failures only: a held lock is a planted lock file with a fresh mtime (a live
 * peer), and the failure is a directory swapped in where the document was, met inside the lock.
 */
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryFileLockError, writeFileExclusively } from "./memory-file-lock.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function storeFile(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-publish-after-flush-")));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}
const note = (content: string) => ({ scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, content, tags: [], importance: 0.5 });
const store = (file: string) => new FileMemoryStore(file, { embedder: null, selector: null, graph: false, encryption: false });
const contents = async (s: FileMemoryStore) => (await s.list()).map((record) => record.content);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PEER = "held by a live peer";
/** A live peer holding the store lock: its lock file keeps a fresh mtime, so it is never judged stale. */
function holdLock(file: string): () => void {
  const lock = `${file}.lock`;
  writeFileSync(lock, PEER);
  const beat = setInterval(() => { const now = new Date(); try { utimesSync(lock, now, now); } catch { /* released */ } }, 1_000);
  return () => { clearInterval(beat); rmSync(lock, { force: true }); };
}
/** How a promise settles within `ms`: its value, its error, or "pending". */
async function within<T>(promise: Promise<T>, ms: number): Promise<{ state: "resolved"; value: T } | { state: "rejected"; error: unknown } | { state: "pending" }> {
  let timer: NodeJS.Timeout | undefined;
  const pending = new Promise<{ state: "pending" }>((resolve) => { timer = setTimeout(() => resolve({ state: "pending" }), ms); });
  try {
    return await Promise.race([promise.then((value) => ({ state: "resolved" as const, value }), (error: unknown) => ({ state: "rejected" as const, error })), pending]);
  } finally { clearTimeout(timer); }
}

describe("FileMemoryStore publishes a write only after it is on disk", () => {
  it("a put waiting for the store lock is invisible to list() and search() on the same instance", async () => {
    const file = await storeFile();
    const s = store(file);
    await s.put(note("SEED kept"));
    const release = holdLock(file);
    const pending = s.put(note("PENDING note waiting for the lock"));
    pending.catch(() => undefined);
    try {
      await delay(200);
      expect(await contents(s)).toEqual(["SEED kept"]);
      const found = await s.search({ text: "PENDING note waiting", scopes: ["workspace"], workspaceId: "w", limit: 5 });
      expect(found.map((result) => result.record.content)).not.toContain("PENDING note waiting for the lock");
      expect(await readFile(file, "utf8")).not.toContain("PENDING");
    } finally { release(); }
    const saved = await pending;
    expect(await contents(s)).toContain("PENDING note waiting for the lock");
    expect(await s.isDurable(saved.id)).toBe(true);
  });

  it("a put that fails inside the lock leaves no cached record, and a later put does not publish it", async () => {
    const file = await storeFile();
    const s = store(file);
    await s.put(note("SEED kept"));
    const original = await readFile(file, "utf8");
    const release = holdLock(file);
    const failed = s.put(note("FAILED note never stored"));
    failed.catch(() => undefined);
    await delay(150);
    // The document becomes a directory while the put waits; the put meets it inside the lock and fails.
    await rm(file);
    await mkdir(file);
    await writeFile(path.join(file, "occupied"), "x");
    release();
    const outcome = await within(failed, 10_000);
    expect(outcome.state).toBe("rejected");
    await rm(file, { recursive: true });
    await writeFile(file, original);
    expect(await contents(s)).toEqual(["SEED kept"]);
    await s.put(note("LATER note"));
    const disk = await readFile(file, "utf8");
    expect(disk).toContain("LATER note");
    expect(disk).not.toContain("FAILED note never stored");
    expect(await contents(store(file))).toEqual(["SEED kept", "LATER note"]);
  });

  it("an aborted wait for the store lock rejects at once, caches and writes nothing, and leaves the holder's lock alone", async () => {
    const file = await storeFile();
    const s = store(file);
    await s.put(note("SEED kept"));
    const release = holdLock(file);
    const controller = new AbortController();
    const pending = s.put(note("ABORTED note"), { signal: controller.signal });
    pending.catch(() => undefined);
    let outcome: Awaited<ReturnType<typeof within>>;
    try {
      setTimeout(() => controller.abort(new Error("run canceled")), 100);
      outcome = await within(pending, 3_000);
      expect(readFileSync(`${file}.lock`, "utf8")).toBe(PEER);
    } finally { release(); }
    expect(outcome.state).toBe("rejected");
    const error = (outcome as { error: unknown }).error;
    expect(error).toBeInstanceOf(MemoryFileLockError);
    expect((error as MemoryFileLockError).code).toBe("MEMORY_LOCK_WAIT_ABORTED");
    await delay(100);
    expect(await contents(s)).toEqual(["SEED kept"]);
    expect(await readFile(file, "utf8")).not.toContain("ABORTED note");
  });

  it("lockTimeoutMs bounds the wait for the store lock; the refusal caches and writes nothing", async () => {
    const file = await storeFile();
    const s = store(file);
    await s.put(note("SEED kept"));
    const release = holdLock(file);
    const pending = s.put(note("TIMED-OUT note"), { lockTimeoutMs: 300 });
    pending.catch(() => undefined);
    let outcome: Awaited<ReturnType<typeof within>>;
    try { outcome = await within(pending, 3_000); } finally { release(); }
    expect(outcome.state).toBe("rejected");
    expect((outcome as { error: unknown }).error).toMatchObject({ name: "MemoryFileLockError", code: "MEMORY_LOCK_TIMEOUT" });
    await delay(100);
    expect(await contents(s)).toEqual(["SEED kept"]);
    expect(await readFile(file, "utf8")).not.toContain("TIMED-OUT note");
  });

  it("a writer queued in-process behind another honours its own signal", async () => {
    const file = await storeFile();
    await store(file).put(note("SEED kept"));
    const release = holdLock(file);
    const first = store(file).put(note("FIRST waits on the peer"));
    first.catch(() => undefined);
    const controller = new AbortController();
    const second = store(file).put(note("SECOND queued behind the first"), { signal: controller.signal });
    second.catch(() => undefined);
    let outcome: Awaited<ReturnType<typeof within>>;
    try {
      setTimeout(() => controller.abort(new Error("run canceled")), 100);
      outcome = await within(second, 3_000);
    } finally { release(); }
    expect(outcome.state).toBe("rejected");
    expect((outcome as { error: unknown }).error).toMatchObject({ code: "MEMORY_LOCK_WAIT_ABORTED" });
    await first;
    await delay(100);
    expect(await readFile(file, "utf8")).not.toContain("SECOND queued");
  });

  it("an abort that lands after the lock is held publishes nothing: the check runs right before the rename", async () => {
    const file = await storeFile();
    await writeFile(file, "ORIGINAL\n");
    const controller = new AbortController();
    const write = writeFileExclusively(file, async () => { controller.abort(new Error("run canceled")); return "REPLACEMENT\n"; }, { signal: controller.signal });
    const outcome = await within(write, 3_000);
    expect(outcome.state).toBe("rejected");
    expect((outcome as { error: unknown }).error).toMatchObject({ name: "MemoryFileLockError", code: "MEMORY_WRITE_ABORTED" });
    expect(await readFile(file, "utf8")).toBe("ORIGINAL\n");
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it("existing semantics hold: concurrent puts on one instance and on two instances all land and are read back", async () => {
    const file = await storeFile();
    const a = store(file), b = store(file);
    const saved = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? a : b).put(note(`CONCURRENT ${i}`))));
    const expected = saved.map((record) => record.id).sort();
    for (const reader of [a, b, store(file)]) expect((await reader.list()).map((record) => record.id).sort()).toEqual(expected);
    for (const record of saved) expect(await a.isDurable(record.id)).toBe(true);
    expect(await a.delete(saved[0]!.id)).toBe(true);
    expect((await b.list()).map((record) => record.id)).not.toContain(saved[0]!.id);
    expect(await contents(store(file))).toHaveLength(11);
  });
});
