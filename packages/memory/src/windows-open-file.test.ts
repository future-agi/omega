import { closeSync, openSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const refuse = vi.hoisted(() => ({
  rename: [] as string[],
  rm: [] as string[],
  onRefusal: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (load) => {
  const actual = await load<typeof import("node:fs/promises")>();
  const guard = async (codes: string[]): Promise<void> => {
    const code = codes.shift();
    if (code === undefined) return;
    await refuse.onRefusal?.();
    throw Object.assign(new Error(`${code}: operation not permitted`), { code });
  };
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      await guard(refuse.rename);
      await actual.rename(from, to);
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (String(args[0]).endsWith(".lock")) await guard(refuse.rm);
      await actual.rm(...args);
    },
  };
});

import { writeFileAtomically, writeFileExclusively } from "./memory-file-lock.js";
import { onceFileIsFree } from "./windows-open-file.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const on = (value: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { ...platform, value });

describe("a memory file that another program has open on Windows", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-open-file-"));
    file = path.join(dir, "memory.json");
    await writeFile(file, "old");
    refuse.rename = [];
    refuse.rm = [];
    refuse.onRefusal = undefined;
  });
  afterEach(async () => {
    Object.defineProperty(process, "platform", platform);
    await rm(dir, { recursive: true, force: true });
  });

  it("is written once the other program lets go, and its lock is removed", async () => {
    on("win32");
    refuse.rename = ["EPERM", "EBUSY"];
    refuse.rm = ["EBUSY"];
    await writeFileExclusively(file, async () => "new");
    expect(await readFile(file, "utf8")).toBe("new");
    refuse.rename = ["EACCES"];
    await writeFileAtomically(file, "newer");
    expect(await readFile(file, "utf8")).toBe("newer");
    expect(await readdir(dir)).toEqual(["memory.json"]);
  });

  it("is left alone when another writer took the lock during the wait", async () => {
    on("win32");
    refuse.rename = ["EPERM"];
    refuse.onRefusal = () => writeFile(`${file}.lock`, "another writer");
    await expect(writeFileExclusively(file, async () => "new")).rejects.toMatchObject({
      code: "EPERM",
    });
    expect(await readFile(file, "utf8")).toBe("old");
    expect(await readFile(`${file}.lock`, "utf8")).toBe("another writer");
  });

  it("is left alone when the caller stops the write during the wait", async () => {
    on("win32");
    const stop = new AbortController();
    refuse.rename = ["EPERM"];
    refuse.onRefusal = async () => stop.abort();
    await expect(
      writeFileExclusively(file, async () => "new", { signal: stop.signal }),
    ).rejects.toMatchObject({ code: "EPERM" });
    expect(await readFile(file, "utf8")).toBe("old");
  });

  it("keeps the refusal of other systems as it is", async () => {
    on("linux");
    refuse.rename = ["EPERM"];
    await expect(writeFileExclusively(file, async () => "new")).rejects.toMatchObject({
      code: "EPERM",
    });
    expect(await readFile(file, "utf8")).toBe("old");
  });

  it.runIf(platform.value === "win32")("outlasts a real reader", async () => {
    const reader = openSync(file, "r");
    setTimeout(() => closeSync(reader), 150);
    await writeFileExclusively(file, async () => "new");
    expect(await readFile(file, "utf8")).toBe("new");
  });

  it("reads the clock only once an operation is refused", async () => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    const now = vi.spyOn(Date, "now");
    try {
      await onceFileIsFree(async () => undefined);
      expect(now).not.toHaveBeenCalled();
      let held = true;
      await onceFileIsFree(async () => {
        if (!held) return;
        held = false;
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      });
      expect(now).toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });
});
