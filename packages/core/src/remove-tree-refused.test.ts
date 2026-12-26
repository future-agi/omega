import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTree, removeTreeSync } from "./remove-tree.js";

/** What a disk or another owner refuses, which a test cannot have for real: by the last part of the name. */
const asked = vi.hoisted(() => ({ times: 0 }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof fs>();
  const refusal = (code: string) => Object.assign(new Error(`${code}: refused`), { code });
  return {
    ...real,
    unlinkSync: (at: fs.PathLike) => {
      if (!String(at).endsWith("/of-root")) return real.unlinkSync(at);
      asked.times++;
      throw refusal("EACCES");
    },
    rmdirSync: (at: fs.PathLike) => {
      if (String(at).endsWith("/mounted")) throw refusal("EBUSY");
      return real.rmdirSync(at);
    },
    fstatSync: (folder: number) => {
      const found = real.fstatSync(folder);
      if (real.readlinkSync(`/proc/self/fd/${folder}`).endsWith("/other-disk")) found.dev++;
      return found;
    },
  };
});

let base: string, folder: string;
beforeEach(() => {
  asked.times = 0;
  base = fs.mkdtempSync(path.join(tmpdir(), "omega-refused-"));
  folder = path.join(base, "folder");
});
afterEach(() => fs.rmSync(base, { recursive: true }));
const write = (...names: string[]): void => {
  for (const name of names) {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    fs.writeFileSync(path.join(folder, name), "");
  }
};
const left = (): string[] =>
  fs
    .readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)))
    .sort();

describe.runIf(process.platform === "linux")("what cannot be deleted", () => {
  it.each([
    ["removeTree", removeTree],
    ["removeTreeSync", async (at: string) => removeTreeSync(at)],
  ])("stays alone: %s deletes everything else and says so", async (_, remove) => {
    write("a/1", "a/2", "b/of-root", "b/3", "b/c/4", "z/5", "6");
    await expect(remove(folder)).rejects.toThrow("EACCES");
    expect(left()).toEqual(["b/of-root"]);
  });

  it("is tried twice and no more, however far down it is", () => {
    write(path.join(...Array.from({ length: 30 }, () => "d"), "of-root"));
    expect(() => removeTreeSync(folder)).toThrow("EACCES");
    expect(asked.times).toBe(2);
  });

  it("is never anything on another disk that is mounted in the folder", () => {
    write("a", "mounted/letter", "deep/mounted/letter", "other-disk/letter", "z/b");
    expect(() => removeTreeSync(folder)).toThrow("EBUSY");
    expect(left()).toEqual(["deep/mounted/letter", "mounted/letter", "other-disk/letter"]);
  });
});
