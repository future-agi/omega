import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";

const hooks = vi.hoisted(() => ({
  symlinks: 0,
  looks: 0,
  onLook: undefined as ((look: number) => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async symlink() {
      hooks.symlinks += 1;
      throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
    },
    async lstat(...args: Parameters<typeof actual.lstat>) {
      if (String(args[0]).endsWith(".selection-dispatch.lock")) {
        hooks.looks += 1;
        await hooks.onLook?.(hooks.looks);
      }
      return actual.lstat(...args);
    },
  };
});

const platform = Object.getOwnPropertyDescriptor(process, "platform") ?? {
  value: process.platform,
};
const FACT = { scope: "workspace" as const, workspaceId: "w", tags: [], importance: 0.5 };
const TIMEOUT = { code: "MEMORY_LOCK_TIMEOUT" };

describe("an empty lease file that a killed process left on Windows", () => {
  let directory: string;
  let lock: string;
  let store: FileMemoryStore;
  beforeEach(async () => {
    directory = await realpath(await mkdtemp(path.join(tmpdir(), "empty-lease-")));
    const file = path.join(directory, "memory.json");
    lock = `${file}.selection-dispatch.lock`;
    store = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    Object.defineProperty(process, "platform", platform);
    Object.assign(hooks, { symlinks: 0, looks: 0, onLook: undefined });
    await rm(directory, { recursive: true, force: true });
  });
  const put = () => store.put({ ...FACT, content: "written" });
  const ownerText = (pid: number) => {
    const domain = createHash("sha256").update(hostname()).digest("hex").slice(0, 16);
    return `omega-memory-dispatch-v1-${domain}-${pid}-00000000-0000-0000-0000-000000000000`;
  };
  /** Every look at the lease takes `ms` on a clock of its own, so the watch needs no real time. */
  const clock = (ms: number) =>
    vi.spyOn(performance, "now").mockImplementation(() => 1_000_000 + hooks.looks * ms);

  it("is not made any more: no symbolic link is asked for", async () => {
    await put();
    expect(hooks.symlinks).toBe(0);
    expect(await readdir(directory)).toEqual(["memory.json"]);
  });

  it("is removed after it was watched for 10 seconds", async () => {
    await writeFile(lock, "");
    clock(500);
    await put();
    expect(hooks.looks).toBeGreaterThanOrEqual(21);
    expect(await readdir(directory)).toEqual(["memory.json"]);
  });

  it("is not removed when the looks are far apart, as after the computer slept", async () => {
    await writeFile(lock, "");
    clock(2_000);
    await expect(put()).rejects.toMatchObject(TIMEOUT);
    expect(await readdir(directory)).toEqual([path.basename(lock)]);
  });

  it("is kept when it is a lease by the last look, under the claim", async () => {
    await writeFile(lock, "");
    clock(500);
    hooks.onLook = async (look) => {
      if (look !== 22) return;
      await writeFile(lock, ownerText(process.pid));
      vi.spyOn(performance, "now").mockImplementation(() => 1_000_000 + 60_000);
    };
    await expect(put()).rejects.toMatchObject(TIMEOUT);
    expect(await readFile(lock, "utf8")).toBe(ownerText(process.pid));
    expect(await readdir(directory)).toEqual([path.basename(lock)]);
  });

  it("is left to a living process that is removing it, and taken over from a dead one", async () => {
    await writeFile(lock, "");
    clock(500);
    const claim = `${lock}.reap-empty`;
    await writeFile(claim, ownerText(process.pid));
    await expect(put()).rejects.toMatchObject(TIMEOUT);
    expect((await readdir(directory)).sort()).toEqual(
      [lock, claim].map((file) => path.basename(file)),
    );
    await writeFile(claim, ownerText(spawnSync(process.execPath, ["-e", ""]).pid));
    await put();
    expect(await readdir(directory)).toEqual(["memory.json"]);
  });
});
