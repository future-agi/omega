/** The dispatch lock on a disk without symbolic links: there it is a directory that holds a file with the owner's name. */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isDeadMemoryDispatchOwner,
  reapLockDirectory,
  releaseLockDirectory,
  takeMemoryDispatchLock,
} from "./memory-dispatch-lock.js";
import { FileMemoryStore } from "./stores/memory.js";
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  // As a FAT disk answers: a name that is taken comes first.
  const symlink = async (_target: string, at: string): Promise<void> => {
    const there = await real.lstat(at).then(
      () => true,
      () => false,
    );
    const code = there ? "EEXIST" : "EPERM";
    throw Object.assign(new Error(`${code}: symlink '${at}'`), { code });
  };
  return { ...real, symlink };
});
let dir = "";
let lock = "";
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), "omega-dispatch-lock-"));
  lock = path.join(dir, "memory.json.selection-dispatch.lock");
});
afterEach(() => fs.rm(dir, { recursive: true, force: true }));
const DOMAIN = "0123456789abcdef";
const UUID = "00000000-0000-4000-8000-000000000001";
const owner = (pid: number, id = UUID) => `omega-memory-dispatch-v1-${DOMAIN}-${pid}-${id}`;
const isDead = (name: string) => isDeadMemoryDispatchOwner(name, DOMAIN);
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;
const taken = expect.objectContaining({ code: "EEXIST" });
const note = (content: string) => ({
  scope: "global" as const,
  kind: "semantic" as const,
  content,
  tags: [],
  importance: 0.5,
});
describe.skipIf(process.platform === "win32")("the lock directory", () => {
  it("names its owner, is refused to others, and only its owner gives it back", async () => {
    const [mine, other] = [owner(process.pid), owner(process.pid, UUID.replace("1", "2"))];
    await takeMemoryDispatchLock(mine, lock);
    expect(await fs.readdir(lock)).toEqual([mine]);
    await expect(takeMemoryDispatchLock(other, lock)).rejects.toEqual(taken);
    await releaseLockDirectory(lock, other);
    expect(await fs.readdir(lock)).toEqual([mine]);
    await releaseLockDirectory(lock, mine);
    expect(await fs.readdir(dir)).toEqual([]);
    await releaseLockDirectory(lock, mine); // already gone
  });
  it("has one owner when many take it at once", async () => {
    const owners = Array.from({ length: 20 }, (_, at) => owner(process.pid, UUID.slice(2) + at));
    const took = await Promise.allSettled(owners.map((one) => takeMemoryDispatchLock(one, lock)));
    expect(took.filter((one) => one.status === "fulfilled")).toHaveLength(1);
    expect(await fs.readdir(lock)).toEqual([
      owners[took.findIndex((one) => one.status === "fulfilled")],
    ]);
    expect(await fs.readdir(dir)).toHaveLength(1);
  });
  it("is taken from a dead owner and from one stopped while it gave the lock back, not from a living or unknown one", async () => {
    await takeMemoryDispatchLock(owner(deadPid()), lock);
    expect(await reapLockDirectory(lock, isDead)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    await fs.mkdir(lock);
    expect(await reapLockDirectory(lock, isDead)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    for (const name of [owner(process.ppid), owner(process.pid), "somebody else"]) {
      await fs.mkdir(lock);
      await fs.writeFile(path.join(lock, name), "");
      expect(await reapLockDirectory(lock, isDead), name).toBe(false);
      expect(await fs.readdir(lock)).toEqual([name]);
      await fs.rm(lock, { recursive: true });
    }
    await fs.writeFile(lock, "a file");
    expect(await reapLockDirectory(lock, isDead)).toBe(false);
    expect(existsSync(lock)).toBe(true);
  });
});
describe.skipIf(process.platform === "win32")("a memory on a disk without symbolic links", () => {
  it("saves, finds and deletes, and leaves no lock", async () => {
    const file = path.join(dir, "memory.json");
    const store = new FileMemoryStore(file, { encryption: false });
    const saved = await store.put(note("The API port is 9090"));
    await store.put(note("gone"));
    const [, gone] = await store.list();
    expect(await store.delete(gone!.id)).toBe(true);
    const next = new FileMemoryStore(file, { encryption: false });
    expect(
      (await next.search({ text: "API port", scopes: ["global"] })).map((hit) => hit.record.id),
    ).toEqual([saved.id]);
    expect((await fs.readdir(dir)).filter((name) => name.includes("lock"))).toEqual([]);
  });
});
