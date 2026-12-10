import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FileThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

afterEach(() => {
  vi.useRealTimers();
});

const lockFor = (directory: string, sessionId: string) =>
  path.join(directory, `${createHash("sha256").update(sessionId).digest("hex")}.jsonl.lock`);
const turn = (index: number): Message[] => [{ role: "user", content: `fixture-${index}` }];

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-thread-append-batch-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Parallel appends to one session with the default lock: every append is stored, in call order, none
// waits out the lock timeout, and the run stays in the range of the unlocked append (hundreds of
// milliseconds, not seconds). The bound is loose so a loaded test host does not fail it.
it.each([50, 200, 400])("stores %i parallel same-session appends in call order with the default lock", async (count) => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    const started = performance.now();
    const outcomes = await Promise.allSettled(Array.from({ length: count }, (_, index) => store.append("fixture-session", turn(index))));
    const elapsed = performance.now() - started;
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
    expect(await store.load("fixture-session")).toEqual(Array.from({ length: count }, (_, index) => turn(index)[0]));
    expect(elapsed).toBeLessThan(2_000);
    expect((await readdir(directory)).filter((name) => name.endsWith(".lock"))).toEqual([]);
  });
}, 30_000);

// Two stores on one directory in one process share the per-session order, as one store does.
it("stores interleaved parallel appends from two stores on one directory in call order", async () => {
  await withDirectory(async (directory) => {
    const first = new FileThreadStore({ directory });
    const second = new FileThreadStore({ directory });
    const outcomes = await Promise.allSettled(Array.from({ length: 200 }, (_, index) =>
      (index % 2 === 0 ? first : second).append("fixture-session", turn(index))));
    expect(outcomes.filter((outcome) => outcome.status === "rejected")).toEqual([]);
    expect(await first.load("fixture-session")).toEqual(Array.from({ length: 200 }, (_, index) => turn(index)[0]));
  });
}, 30_000);

// A clear or popLast called between appends applies at its place in call order.
it("applies a clear and a popLast at their place among parallel appends", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    const before = Array.from({ length: 20 }, (_, index) => store.append("fixture-session", turn(index)));
    const cleared = store.clear("fixture-session");
    const after = Array.from({ length: 20 }, (_, index) => store.append("fixture-session", turn(100 + index)));
    const popped = store.popLast("fixture-session", 5);
    const last = store.append("fixture-session", turn(200));
    await Promise.all([...before, cleared, ...after, last]);
    expect(await popped).toEqual(Array.from({ length: 5 }, (_, index) => turn(115 + index)[0]));
    expect(await store.load("fixture-session")).toEqual([
      ...Array.from({ length: 15 }, (_, index) => turn(100 + index)[0]),
      turn(200)[0]
    ]);
  });
}, 30_000);

// Sessions do not wait on each other: a held lock on one session leaves another session's appends free.
it("does not delay another session while one session's lock is held", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    const lock = lockFor(directory, "fixture-held");
    await writeFile(lock, "fixture-unowned-lock", { mode: 0o600 });
    const held = store.append("fixture-held", turn(0));
    held.catch(() => undefined);
    const started = performance.now();
    await Promise.all(Array.from({ length: 50 }, (_, index) => store.append("fixture-free", turn(index))));
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(await store.load("fixture-free")).toHaveLength(50);
    await rm(lock, { force: true });
    await held;
    expect(await store.load("fixture-held")).toEqual(turn(0));
  });
}, 30_000);

// While another holder keeps a fresh lock, every queued append rejects with the lock timeout and writes
// nothing; once the lock is free, the next append is stored (the queue is not left blocked).
it("rejects every queued append with the lock timeout and then appends once the lock is free", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    const lock = lockFor(directory, "fixture-session");
    await writeFile(lock, "fixture-unowned-lock", { mode: 0o600 });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const pending = Array.from({ length: 5 }, (_, index) => store.append("fixture-session", turn(index)));
    for (const append of pending) append.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    vi.setSystemTime(Date.now() + 10_001);
    for (const append of pending) await expect(append).rejects.toThrow(/Timed out after 10000ms waiting for the lock/);
    vi.useRealTimers();
    expect(await readFile(lock, "utf8")).toBe("fixture-unowned-lock");
    expect(await store.load("fixture-session")).toEqual([]);
    await rm(lock, { force: true });
    await store.append("fixture-session", turn(9));
    expect(await store.load("fixture-session")).toEqual(turn(9));
  });
}, 30_000);

// A failed write rejects only its own append: the appends queued with it are still stored, after a
// torn tail is removed.
it("rejects only the append whose message cannot be serialized", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    const cyclic: Record<string, unknown> = { role: "user" };
    cyclic.content = cyclic;
    const outcomes = await Promise.allSettled([
      store.append("fixture-session", turn(0)),
      store.append("fixture-session", [cyclic as unknown as Message]),
      store.append("fixture-session", turn(2))
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(await store.load("fixture-session")).toEqual([turn(0)[0], turn(2)[0]]);
  });
}, 30_000);

// Writes queued behind a turn that waits for a held lock are rejected with it when it times out, so an
// edit between appends does not make the later appends wait for a second timeout.
it("rejects the writes queued behind a turn that times out on a held lock, in one timeout", async () => {
  await withDirectory(async (directory) => {
    const store = new FileThreadStore({ directory });
    const lock = lockFor(directory, "fixture-session");
    await writeFile(lock, "fixture-unowned-lock", { mode: 0o600 });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const pending: Promise<unknown>[] = [
      ...Array.from({ length: 300 }, (_, index) => store.append("fixture-session", turn(index))),
      store.clear("fixture-session"),
      ...Array.from({ length: 300 }, (_, index) => store.append("fixture-session", turn(300 + index))),
      store.popLast("fixture-session", 1)
    ];
    for (const write of pending) write.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    vi.setSystemTime(Date.now() + 10_001);
    const outcomes = await Promise.allSettled(pending);
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toEqual([]);
    for (const outcome of outcomes) expect(String((outcome as PromiseRejectedResult).reason)).toMatch(/Timed out after 10000ms waiting for the lock/);
    vi.useRealTimers();
    expect(await readFile(lock, "utf8")).toBe("fixture-unowned-lock");
    await rm(lock, { force: true });
    await store.append("fixture-session", turn(9));
    expect(await store.load("fixture-session")).toEqual(turn(9));
  });
}, 30_000);
