import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FileThreadStore } from "./thread-memory.js";

afterEach(() => {
  vi.useRealTimers();
});

const lockFor = (directory: string, sessionId: string) =>
  path.join(directory, `${createHash("sha256").update(sessionId).digest("hex")}.jsonl.lock`);

// A holder that died on another host or container leaves a lock whose pid is alive here (pid reuse) or
// that names no owner; only the lock's age can free it.
it.each([
  ["a reused live pid", JSON.stringify({ pid: 1, token: "fixture-dead-holder" })],
  ["no owner record", "fixture-unowned-lock"]
])("appends past a lock left by a dead holder with %s once it is older than staleMs", async (_label, content) => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-thread-stale-lock-"));
  try {
    const store = new FileThreadStore({ directory });
    const lock = lockFor(directory, "fixture-session");
    await writeFile(lock, content, { mode: 0o600 });
    const anHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(lock, anHourAgo, anHourAgo);
    const started = Date.now();
    await store.append("fixture-session", [{ role: "user", content: "fixture" }]);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await store.load("fixture-session")).toEqual([{ role: "user", content: "fixture" }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

// Every append takes the per-session lock, with or without session edits. A lock younger than staleMs
// whose holder is alive (or unknown) is waited on, and the append rejects after the 10 s default timeout
// without writing or taking the lock over. Only Date is faked, so the file system stays real.
it.each([
  ["default options", (directory: string) => ({ directory })],
  ["inherited false", (directory: string) => Object.assign(Object.create({ lockAppends: false }) as { directory: string }, { directory })],
  ["an own getter", (directory: string) => ({ directory, get lockAppends(): boolean { throw new Error("must not read getter"); } })],
] as const)("rejects an append with the lock timeout while a fresh lock is held with %s", async (_label, options) => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-thread-fresh-lock-"));
  try {
    const store = new FileThreadStore(options(directory));
    const lock = lockFor(directory, "fixture-session");
    await writeFile(lock, "fixture-unowned-lock", { mode: 0o600 });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const pending = store.append("fixture-session", [{ role: "user", content: "fixture" }]);
    pending.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    vi.setSystemTime(Date.now() + 10_001);
    await expect(pending).rejects.toThrow(/Timed out after 10000ms waiting for the lock/);
    vi.useRealTimers();
    expect(await readFile(lock, "utf8")).toBe("fixture-unowned-lock");
    expect(await store.load("fixture-session")).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

// lockAppends: false restores the unlocked append: a held lock file does not delay or block it, and the
// lock file is left as it was.
it("appends without waiting on a held lock when lockAppends is false", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "omega-thread-unlocked-append-"));
  try {
    const store = new FileThreadStore({ directory, lockAppends: false });
    const lock = lockFor(directory, "fixture-session");
    await writeFile(lock, "fixture-unowned-lock", { mode: 0o600 });
    const started = Date.now();
    await store.append("fixture-session", [{ role: "user", content: "fixture" }]);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await readFile(lock, "utf8")).toBe("fixture-unowned-lock");
    expect(await store.load("fixture-session")).toEqual([{ role: "user", content: "fixture" }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

it("rejects a non-boolean lockAppends", () => {
  expect(() => new FileThreadStore({ directory: tmpdir(), lockAppends: "no" as unknown as boolean })).toThrow(TypeError);
});
