import { linkSync, statSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { hasSecondName } from "./store-file-write.js";
import { FileMemoryStore } from "./stores/memory.js";

// Windows refuses a rename over a file that is open. The refusal is simulated, so this runs on every host.
const hooks = vi.hoisted(() => ({
  on: false,
  open: new Map<number, string>(),
  unreadable: "",
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const refuseOpen = (target: string) => {
    if (hooks.on && [...hooks.open.values()].includes(path.basename(target)))
      throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
  };
  const wrapped = {
    ...actual,
    openSync(...args: Parameters<typeof actual.openSync>) {
      const fd = actual.openSync(...args);
      hooks.open.set(fd, path.basename(String(args[0])));
      return fd;
    },
    closeSync(fd: number) {
      hooks.open.delete(fd);
      actual.closeSync(fd);
    },
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      if (hooks.unreadable !== "" && String(args[0]) === hooks.unreadable)
        throw Object.assign(new Error("EPERM: operation not permitted, lstat"), { code: "EPERM" });
      return actual.lstatSync(...args);
    }) as typeof actual.lstatSync,
    renameSync(...args: Parameters<typeof actual.renameSync>) {
      refuseOpen(String(args[1]));
      actual.renameSync(...args);
    },
  };
  return { ...wrapped, default: wrapped };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async rename(...args: Parameters<typeof actual.rename>) {
      const target = String(args[1]);
      if (hooks.on && target.endsWith("memory.json")) {
        if ([...hooks.open.values()].includes("memory.json"))
          throw Object.assign(new Error("EPERM: operation not permitted, rename"), {
            code: "EPERM",
          });
      }
      return actual.rename(...args);
    },
  };
});

const platform = Object.getOwnPropertyDescriptor(process, "platform");
const FACT = {
  scope: "workspace" as const,
  workspaceId: "w",
  kind: "semantic" as const,
  tags: [],
  importance: 0.5,
  metadata: { omegaRetentionClass: "operational" },
};

describe("erasing from a memory file on Windows", () => {
  let directory: string;
  let file: string;
  let store: FileMemoryStore;
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(path.join(tmpdir(), "erase-windows-")));
    file = path.join(directory, "memory.json");
    store = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    hooks.on = true;
  });
  afterEach(async () => {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    hooks.on = false;
    hooks.unreadable = "";
    await rm(directory, { recursive: true, force: true });
  });

  it("does not keep the file open while it replaces it, and proves the erase", async () => {
    const record = await store.put({ ...FACT, content: "my editor is helix" });
    await store.put({ ...FACT, content: "kept" });
    const receipt = await verifiablyDeleteMemory(store, record.id);
    expect(receipt).toMatchObject({ verified: true });
    expect(await readFile(file, "utf8")).not.toContain("helix");
    expect((await store.list()).map((row) => row.content)).toEqual(["kept"]);
  });

  it("does not call an erase verified while a second name holds the old file", async () => {
    const record = await store.put({ ...FACT, content: "my editor is helix" });
    linkSync(file, path.join(directory, "second-name"));
    expect(statSync(file).nlink).toBe(2);
    const receipt = await verifiablyDeleteMemory(store, record.id);
    expect(receipt).toMatchObject({
      verified: false,
      physicalResidualReason: "hardlinked_store_file",
    });
  });

  it("counts a file whose names cannot be counted as one with a second name", async () => {
    expect(hasSecondName(file)).toBe(false);
    await writeFile(file, "old");
    expect(hasSecondName(file)).toBe(false);
    hooks.unreadable = file;
    expect(hasSecondName(file)).toBe(true);
  });
});
