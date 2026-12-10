import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

// The tombstone sidecar is written with the synchronous fs calls of `node:fs`; each can be made to fail on demand.
const inject = vi.hoisted(() => ({ rename: undefined as Error | undefined, write: undefined as Error | undefined, fsync: undefined as Error | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      if (inject.rename !== undefined && to.endsWith(".tombstones.json")) throw inject.rename;
      return actual.renameSync(from, to);
    },
    // A failed write still leaves a partial temp file behind, as a full disk does (the sidecar is the only synchronous writer while a tombstone runs).
    writeSync: ((fd: number, data: Uint8Array, ...rest: unknown[]) => {
      if (inject.write !== undefined) {
        (actual.writeSync as (...args: unknown[]) => number)(fd, data.subarray(0, 8), ...rest.map((value, index) => (index === 1 ? Math.min(Number(value), 8) : value)));
        throw inject.write;
      }
      return (actual.writeSync as (...args: unknown[]) => number)(fd, data, ...rest);
    }) as typeof actual.writeSync,
    fsyncSync: ((fd: number) => {
      if (inject.fsync !== undefined) throw inject.fsync;
      return actual.fsyncSync(fd);
    }) as typeof actual.fsyncSync
  };
});

const { FileMemoryStore } = await import("./stores/memory.js");

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });
afterEach(() => { inject.rename = undefined; inject.write = undefined; inject.fsync = undefined; vi.restoreAllMocks(); });

async function fresh() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-tombstone-temp-"));
  dirs.push(dir);
  return { dir, file: path.join(dir, "memory.json") };
}
const operational = { omegaRetentionClass: "operational" } as const;
type Store = InstanceType<typeof FileMemoryStore>;
const put = (store: Store, content: string) => store.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5, metadata: operational });
const stray = async (dir: string) => (await readdir(dir)).filter((name) => /\.tmp/.test(name) || (name.includes(".tombstones.json.") && !name.endsWith(".tombstones.json")));

describe("tombstone sidecar write failure leaves no temp file", () => {
  async function seeded() {
    const { dir, file } = await fresh();
    const store = new FileMemoryStore(file);
    const first = await put(store, "first");
    const second = await put(store, "second");
    await store.tombstone(first.id, { reason: "one" });
    const sidecar = `${file}.tombstones.json`;
    return { dir, store, second, sidecar, before: await readFile(sidecar) };
  }

  it("rename fails: the temp file is unlinked, the sidecar is unchanged, the error propagates", async () => {
    const { dir, store, second, sidecar, before } = await seeded();
    inject.rename = new Error("injected rename failure");
    await expect(store.tombstone(second.id, { reason: "two" })).rejects.toThrow("injected rename failure");
    expect(await stray(dir)).toEqual([]);
    expect((await readFile(sidecar)).equals(before)).toBe(true);
  });

  it("write fails after a partial temp file: the temp file is unlinked, the sidecar is unchanged, the error propagates", async () => {
    const { dir, store, second, sidecar, before } = await seeded();
    inject.write = new Error("injected write failure");
    await expect(store.tombstone(second.id, { reason: "two" })).rejects.toThrow("injected write failure");
    expect(await stray(dir)).toEqual([]);
    expect((await readFile(sidecar)).equals(before)).toBe(true);
  });

  it("fsync fails: the temp file is unlinked, the sidecar is unchanged, the error propagates", async () => {
    const { dir, store, second, sidecar, before } = await seeded();
    inject.fsync = new Error("injected fsync failure");
    await expect(store.tombstone(second.id, { reason: "two" })).rejects.toThrow("injected fsync failure");
    expect(await stray(dir)).toEqual([]);
    expect((await readFile(sidecar)).equals(before)).toBe(true);
  });
});
