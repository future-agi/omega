import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { hostname, tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The next refusals of Windows: the operation, what its path contains, and the code. */
const refusals: { operation: "readFile" | "rm"; path: string; code: string }[] = [];
const refuse = (operation: string, target: unknown) => {
  const at = refusals.findIndex(
    (r) => r.operation === operation && String(target).includes(r.path),
  );
  if (at < 0) return;
  const { code } = refusals.splice(at, 1)[0]!;
  throw Object.assign(new Error(`${code}: ${operation}`), { code });
};

// An ordinary Windows user may not create symbolic links.
vi.mock("node:fs/promises", async (load) => {
  const actual = await load<typeof import("node:fs/promises")>();
  return {
    ...actual,
    symlink: async (...args: Parameters<typeof actual.symlink>) => {
      if (process.platform === "win32")
        throw Object.assign(new Error("EPERM: operation not permitted, symlink"), {
          code: "EPERM",
        });
      await actual.symlink(...args);
    },
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      refuse("readFile", args[0]);
      return await actual.readFile(...args);
    }) as typeof actual.readFile,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      refuse("rm", args[0]);
      await actual.rm(...args);
    },
  };
});

import { FileMemoryStore } from "./stores/memory.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const note = (content: string) => ({
  content,
  scope: "workspace" as const,
  workspaceId: "w",
  kind: "semantic" as const,
  importance: 0.5,
  tags: [],
});

describe("saving a memory on Windows without administrator rights", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-dispatch-lock-"));
    file = path.join(dir, "memory.json");
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  });
  afterEach(async () => {
    Object.defineProperty(process, "platform", platform);
    await rm(dir, { recursive: true, force: true });
  });
  const saved = async () => (await new FileMemoryStore(file).list()).map((r) => r.content).sort();
  const locks = async () => (await readdir(dir)).filter((name) => name.includes("dispatch"));

  it("works for several writers at once and leaves no lock behind", async () => {
    const names = ["a", "b", "c", "d"];
    await Promise.all(names.map((name) => new FileMemoryStore(file).put(note(name))));
    expect(await saved()).toEqual(names);
    expect(await locks()).toEqual([]);
  });

  it("takes over the lock of a process that is gone, and only that", async () => {
    const lock = `${file}.selection-dispatch.lock`;
    const domain = createHash("sha256").update(hostname()).digest("hex").slice(0, 16);
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(lock, `omega-memory-dispatch-v1-${domain}-${gone}-${randomUUID()}`);
    await new FileMemoryStore(file).put(note("after a crash"));
    expect(await saved()).toEqual(["after a crash"]);
    expect(await locks()).toEqual([]);

    await writeFile(lock, `omega-memory-dispatch-v1-${domain}-${process.ppid}-${randomUUID()}`);
    await expect(
      new FileMemoryStore(file).put(note("too early"), { lockTimeoutMs: 200 }),
    ).rejects.toMatchObject({ code: "MEMORY_LOCK_TIMEOUT" });
    expect(await saved()).toEqual(["after a crash"]);
  });

  it("waits when it looks at a lock that its owner is removing", async () => {
    const lock = `${file}.selection-dispatch.lock`;
    const domain = createHash("sha256").update(hostname()).digest("hex").slice(0, 16);
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    await writeFile(lock, `omega-memory-dispatch-v1-${domain}-${gone}-${randomUUID()}`);
    refusals.push({ operation: "readFile", path: ".selection-dispatch.lock", code: "EPERM" });
    await new FileMemoryStore(file).put(note("next in line"));
    expect(refusals).toEqual([]);
    expect(await saved()).toEqual(["next in line"]);
  });

  it("saves the first memory while a virus scanner looks at the new key", async () => {
    refusals.push({ operation: "rm", path: ".key.", code: "EBUSY" });
    await new FileMemoryStore(file).put(note("first"));
    expect(refusals).toEqual([]);
    expect(await saved()).toEqual(["first"]);
    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});
