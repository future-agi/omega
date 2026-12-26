import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeTree, removeTreeSync } from "./remove-tree.js";

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-remove-tree-")));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const ways: readonly (readonly [string, (directory: string) => Promise<void>])[] = [
  ["removeTree", removeTree],
  ["removeTreeSync", async (directory) => removeTreeSync(directory)],
];
const POSIX = process.platform !== "win32";

describe.each(ways)("%s", (_, remove) => {
  it("deletes a folder with everything in it, and says nothing when there is none", async () => {
    const folder = path.join(base, "folder");
    mkdirSync(path.join(folder, "a", "b"), { recursive: true });
    for (let at = 0; at < 1_200; at++) writeFileSync(path.join(folder, "a", `${at}`), "");
    writeFileSync(path.join(folder, "a", "b", "-rf ü"), "");
    await remove(folder);
    expect(readdirSync(base)).toEqual([]);
    await expect(remove(folder)).resolves.toBeUndefined();
  });

  it.runIf(process.platform === "linux")(
    "deletes names that are no text, and folders very far down",
    async () => {
      const folder = path.join(base, "folder");
      mkdirSync(folder);
      writeFileSync(
        Buffer.concat([Buffer.from(`${folder}/`), Buffer.from([0xff, 0xfe, 0x41])]),
        "",
      );
      spawnSync(
        "/bin/sh",
        ["-c", "i=0; while [ $i -lt 1200 ]; do mkdir d && cd d; i=$((i+1)); done; echo a > a"],
        { cwd: folder },
      );
      await remove(folder);
      expect(readdirSync(base)).toEqual([]);
    },
  );

  it.runIf(POSIX)("deletes links and nothing that they lead to", async () => {
    const kept = path.join(base, "kept"),
      folder = path.join(base, "folder");
    mkdirSync(kept);
    writeFileSync(path.join(kept, "letter"), "mine");
    mkdirSync(folder);
    symlinkSync(kept, path.join(folder, "link"));
    symlinkSync("/nowhere", path.join(folder, "dead"));
    await remove(folder);
    const link = path.join(base, "link to kept");
    symlinkSync(kept, link);
    await remove(link);
    expect(readdirSync(base)).toEqual(["kept"]);
    expect(readdirSync(kept)).toEqual(["letter"]);
  });

  it.runIf(POSIX && process.getuid?.() !== 0)(
    "deletes folders that nobody may read or write",
    async () => {
      const folder = path.join(base, "folder");
      for (const name of ["read-only", "closed"]) {
        mkdirSync(path.join(folder, name, "inner"), { recursive: true });
        writeFileSync(path.join(folder, name, "inner", "a"), "");
      }
      for (const place of ["read-only/inner", "read-only"])
        chmodSync(path.join(folder, place), 0o555);
      chmodSync(path.join(folder, "closed", "inner"), 0);
      chmodSync(folder, 0o555);
      await remove(folder);
      expect(readdirSync(base)).toEqual([]);
    },
  );

  it.runIf(POSIX && process.getuid?.() !== 0)("throws when something stays", async () => {
    const parent = path.join(base, "parent");
    mkdirSync(path.join(parent, "folder"), { recursive: true });
    chmodSync(parent, 0o555);
    await expect(remove(path.join(parent, "folder"))).rejects.toThrow();
    chmodSync(parent, 0o755);
    expect(existsSync(path.join(parent, "folder"))).toBe(true);
  });
});

it("lets other work have its turn, however many folders there are", async () => {
  const folder = path.join(base, "folder");
  for (let at = 0; at < 3_000; at++)
    mkdirSync(path.join(folder, `${at % 60}`, `${at}`), { recursive: true });
  let turns = 0;
  const beat = setInterval(() => turns++, 1);
  await removeTree(folder);
  clearInterval(beat);
  expect(turns).toBeGreaterThan(1);
  expect(existsSync(folder)).toBe(false);
});

it.runIf(process.platform === "linux").each([
  ["the folder it is in", "folder/inner"],
  ["the folder above", "folder"],
  ["the parent of the whole", ""],
])("works in the folder it has opened: %s", async (_, moved) => {
  const parent = path.join(base, "parent"),
    inner = path.join(parent, "folder", "inner"),
    other = path.join(base, "other");
  mkdirSync(inner, { recursive: true });
  const like = path.join(other, path.relative(path.join(parent, moved), inner));
  mkdirSync(like, { recursive: true });
  for (let at = 0; at < 6_000; at++) writeFileSync(path.join(inner, `${at}`), "");
  for (let at = 0; at < 6_000; at++) writeFileSync(path.join(like, `${at}`), "mine");
  const removing = removeTree(path.join(parent, "folder"));
  // It has begun, and is not through.
  expect(readdirSync(inner).length).toBeLessThan(6_000);
  expect(readdirSync(inner).length).toBeGreaterThan(0);
  renameSync(path.join(parent, moved), path.join(base, "aside"));
  symlinkSync(other, path.join(parent, moved));
  await removing.catch(() => undefined);
  expect(readdirSync(like)).toHaveLength(6_000);
});
