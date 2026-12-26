/** A key file on a disk that gives every file the same rights: the message names a way that works there. */
import type * as FsPromises from "node:fs/promises";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";

/** `fixed`: every file can be read by all users, whatever it is created with, as on FAT. `refuse`: no new file can be made. */
const disk = vi.hoisted(() => ({ fixed: false, refuse: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof FsPromises>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      if (disk.refuse && args[1] === "wx")
        throw Object.assign(new Error("EROFS"), { code: "EROFS" });
      const handle = await real.open(...args);
      if (disk.fixed) {
        const stat = handle.stat.bind(handle);
        handle.stat = (async () => {
          const stats = await stat();
          stats.mode |= 0o055;
          return stats;
        }) as typeof handle.stat;
      }
      return handle;
    },
  };
});

const note = {
  ...{ kind: "note" as const, scope: "workspace" as const, workspaceId: "ws" },
  ...{ tags: [], importance: 0.5, content: "x" },
};
const USUAL =
  "The memory key file is readable by other users or is owned by another user. Run chmod 600 on it (as its owner) before it is used.";
let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-key-rights-"));
  file = path.join(dir, "memory.json");
});
afterEach(() => {
  disk.fixed = disk.refuse = false;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});
const refusal = async (encryption?: { keyFile: string }): Promise<Error> =>
  await new FileMemoryStore(file, encryption && { encryption }).list().then(
    () => new Error("not refused"),
    (error: Error) => error,
  );

describe.skipIf(process.platform === "win32")("a key file that other users can read", () => {
  it("on a disk that gives every file the same rights, the way that is named opens the memory", async () => {
    await new FileMemoryStore(file).put(note);
    chmodSync(`${file}.key`, 0o755);
    disk.fixed = true;
    const error = await refusal();
    expect(error).toMatchObject({ name: "MemoryFileKeyError", code: "key_invalid" });
    expect(error.message).toContain("Nothing is lost");
    expect(error.message).toContain('OMEGA_MEMORY_FILE_KEY="$(cat <key file>)"');
    expect(error.message).not.toContain("Run chmod 600 on it");
    expect(error.message).not.toContain(dir);
    vi.stubEnv("OMEGA_MEMORY_FILE_KEY", readFileSync(`${file}.key`, "utf8").trim());
    expect((await new FileMemoryStore(file).list()).map(({ content }) => content)).toEqual(["x"]);
    expect(readdirSync(dir).sort()).toEqual(["memory.json", "memory.json.key"]);
  });

  it("on such a disk, a configured key file gets the same text", async () => {
    const keyFile = path.join(dir, "store.key");
    await new FileMemoryStore(file, { encryption: { keyFile } }).put(note);
    chmodSync(keyFile, 0o644);
    disk.fixed = true;
    expect((await refusal({ keyFile })).message).toContain("Nothing is lost");
  });

  it("on an ordinary disk many readers at once get the usual text, and the key file is not touched", async () => {
    await new FileMemoryStore(file).put(note);
    chmodSync(`${file}.key`, 0o644);
    const before = statSync(`${file}.key`, { bigint: true });
    const said = await Promise.all(
      Array.from({ length: 40 }, async () => (await refusal()).message),
    );
    expect([...new Set(said)]).toEqual([USUAL]);
    const after = statSync(`${file}.key`, { bigint: true });
    expect([after.mode, after.ctimeNs]).toEqual([before.mode, before.ctimeNs]);
    expect(readdirSync(dir).sort()).toEqual(["memory.json", "memory.json.key"]);
  });

  it("in a folder where no file can be made, the text is the usual one", async () => {
    await new FileMemoryStore(file).put(note);
    chmodSync(`${file}.key`, 0o644);
    disk.fixed = disk.refuse = true;
    expect((await refusal()).message).toBe(USUAL);
  });

  it("of another owner, the text stays as it was on such a disk too", async () => {
    await new FileMemoryStore(file).put(note);
    disk.fixed = true;
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    expect((await refusal()).message).toContain("Run chmod 600 on it (as its owner)");
  });
});
