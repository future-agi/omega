import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryFileCipher } from "./memory-file-encryption.js";

// Android refuses every hard link an app makes with EACCES, in a directory the app can write to.
const hook = vi.hoisted(() => ({ beforeRefusal: undefined as (() => Promise<void>) | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const link = async (from: string, to: string): Promise<never> => {
    await hook.beforeRefusal?.();
    throw Object.assign(new Error(`EACCES: link '${from}' -> '${to}'`), {
      code: "EACCES",
      syscall: "link",
    });
  };
  return { ...actual, default: { ...actual, link }, link };
});

let dir = "";
const store = () => path.join(dir, "memory.json");
const cipher = () => new MemoryFileCipher(store(), {});

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-memory-no-links-"));
  hook.beforeRefusal = undefined;
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("the memory key file where the system refuses hard links", () => {
  it("is created once, private, and leaves no temporary file", async () => {
    const sealed = await cipher().seal("one");
    const key = await readFile(`${store()}.key`, "utf8");
    if (process.platform !== "win32")
      expect((await stat(`${store()}.key`)).mode & 0o777).toBe(0o600);
    expect(await cipher().open(sealed)).toBe("one");
    await cipher().seal("two");
    expect(await readFile(`${store()}.key`, "utf8")).toBe(key);
    expect(await readdir(dir)).toEqual(["memory.json.key"]);
  });

  it("never replaces a key another process creates in the same moment", async () => {
    const theirs = `${Buffer.alloc(32, 7).toString("base64")}\n`;
    hook.beforeRefusal = () => writeFile(`${store()}.key`, theirs, { mode: 0o600 });
    const sealed = await cipher().seal("one");
    expect(await readFile(`${store()}.key`, "utf8")).toBe(theirs);
    hook.beforeRefusal = undefined;
    expect(await cipher().open(sealed)).toBe("one");
  });
});
