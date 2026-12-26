import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const asked = vi.hoisted((): string[] => []);

// A link named `far` stands for one that Windows would follow to another computer.
vi.mock("./disk-paths.js", async (original) => {
  const own = await original<typeof import("./disk-paths.js")>();
  return {
    ...own,
    isOnThisComputer: (place: string) => path.basename(place) !== "far",
    askDisk: (place: string, ask: (spelling: string) => Promise<unknown>) => {
      asked.push(path.basename(place));
      return own.askDisk(place, ask);
    },
  };
});

const { linksBelowFolder } = await import("./folder-links.js");

let top = "";

beforeEach(async () => {
  asked.length = 0;
  top = await realpath(await mkdtemp(path.join(os.tmpdir(), "folder-links-")));
  await mkdir(path.join(top, "project"));
  await mkdir(path.join(top, "beside"));
  await writeFile(path.join(top, "beside", "notes.txt"), "1\n");
  const kind = process.platform === "win32" ? "junction" : "dir";
  await symlink(path.join(top, "beside"), path.join(top, "project", "near"), kind);
  await symlink(path.join(top, "beside"), path.join(top, "project", "far"), kind);
});

afterEach(() => rm(top, { recursive: true, force: true }));

it("does not look up a link that leads to another computer", async () => {
  const found = await linksBelowFolder(
    path.join(top, "project"),
    { opens: () => true, goesIn: true },
    performance.now() + 20_000,
  );
  expect(found.links.map(({ below }) => below)).toEqual(["near"]);
  expect(found.isIncomplete).toBe(false);
  expect(asked).toContain("beside");
  // Once, for the text of the link itself.
  expect(asked.filter((name) => name === "far")).toEqual(["far"]);
});

it("lists nothing below a folder behind such a link", async () => {
  const found = await linksBelowFolder(
    path.join(top, "project", "far"),
    { opens: () => true, goesIn: true },
    performance.now() + 20_000,
  );
  expect(found).toEqual({ links: [], unclear: [], far: [], isIncomplete: false });
  expect(asked).toEqual([]);
});
