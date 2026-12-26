import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeldStoreDirectory } from "./store-file-write.js";

const named = vi.hoisted(() => ({ ino: 0n }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) => {
    const stats = actual.lstatSync(...args);
    if (stats !== undefined && path.basename(String(args[0])) === "memory.json")
      stats.ino = typeof stats.ino === "bigint" ? named.ino : Number(named.ino);
    return stats;
  }) as typeof actual.lstatSync;
  // Without `/proc/self/fd` the store is written by path, as on macOS and Windows; only there is the number looked at.
  const statSync = ((...args: Parameters<typeof actual.statSync>) => {
    if (String(args[0]).startsWith("/proc/self/fd"))
      throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    return actual.statSync(...args);
  }) as typeof actual.statSync;
  // By path on Linux the file is held open, and its number comes from the descriptor.
  const fstatSync = ((...args: Parameters<typeof actual.fstatSync>) => {
    const stats = actual.fstatSync(...args);
    if (stats.isFile()) stats.ino = typeof stats.ino === "bigint" ? named.ino : Number(named.ino);
    return stats;
  }) as typeof actual.fstatSync;
  const mocked = { ...actual, lstatSync, statSync, fstatSync };
  return { ...mocked, default: mocked };
});

describe("whether a replace of a store file landed", () => {
  let directory: string;
  let held: HeldStoreDirectory;
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(path.join(tmpdir(), "store-file-number-")));
    await writeFile(path.join(directory, "memory.json"), "{}");
    held = HeldStoreDirectory.openSync(directory);
  });
  afterEach(async () => {
    held.closeSync();
    await rm(directory, { recursive: true, force: true });
  });

  it("is told by the exact file number: NTFS gives neighbours that are one number once rounded", () => {
    // As seen on Windows Server 2025: the old and the new file of one save.
    named.ino = 0x20000000000028n;
    const before = held.identityOfSync("memory.json");
    named.ino = 0x20000000000029n;
    expect(Number(0x20000000000028n)).toBe(Number(0x20000000000029n));
    expect(() => held.refuseUnlandedSync("memory.json", before)).not.toThrow();
  });

  it("is still refused when the name holds the old file", () => {
    named.ino = 0x20000000000028n;
    const before = held.identityOfSync("memory.json");
    expect(() => held.refuseUnlandedSync("memory.json", before)).toThrow(/directory moved/);
  });
});
