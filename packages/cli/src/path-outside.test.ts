/** PATH for a hook of the company's in a folder that nobody trusted: no folder of the project, however it is written, and every one of the person's own. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pathOutside } from "./own-programs.js";

/** A name for it, and the folder once the test has made it. */
type Place = readonly [string, () => string];
let root: string;
const at = (...parts: readonly string[]): string => path.join(root, ...parts);
const isWindows = process.platform === "win32";
beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-path-outside-")));
  for (const folder of [
    "home/.local/bin",
    "home/work/repo/.git",
    "home/work/repo/node_modules/.bin",
    "home/work/repo/tools",
    "home/work/repo/packages/a/bin",
    "home/work/plain/node_modules/.bin",
    "home/work/plain/packages/b",
    "usr/bin",
  ])
    mkdirSync(at(folder), { recursive: true });
  symlinkSync(at("home/work/repo/packages/a"), at("home/linked"), isWindows ? "junction" : "dir");
  symlinkSync(
    at("usr/bin"),
    at("home/work/repo/packages/a/leads-out"),
    isWindows ? "junction" : "dir",
  );
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const kept = (open: string, ...entries: readonly string[]): readonly string[] =>
  pathOutside([open], entries.join(path.delimiter), at("home"))
    .split(path.delimiter)
    .filter((one) => one !== "");

describe("in a project", () => {
  it.each<Place>([
    ["a folder of it", () => at("home/work/repo/packages/a/bin")],
    ["the folder itself", () => at("home/work/repo/packages/a")],
    [
      "another way to write it",
      () => `${at("home/work/repo/packages/a")}${path.sep}..${path.sep}a${path.sep}bin${path.sep}`,
    ],
    ["a link that leads into it", () => at("home/linked/bin")],
    ["a link in it that leads out", () => at("home/work/repo/packages/a/leads-out")],
    ["the packages of the repository", () => at("home/work/repo/node_modules/.bin")],
    ["another folder of the repository", () => at("home/work/repo/tools")],
    ["a relative one", () => "bin"],
    ["the folder where it starts", () => "."],
    ["one that is not there", () => at("home/work/repo/packages/a/later")],
  ])("%s is left out", (_name, entry) => {
    expect(kept(at("home/work/repo/packages/a"), entry(), at("usr/bin"))).toEqual([at("usr/bin")]);
  });

  it("the packages above the folder are left out, where no repository says how far the project goes", () => {
    expect(
      kept(
        at("home/work/plain/packages/b"),
        at("home/work/plain/node_modules/.bin"),
        at("home/.local/bin"),
      ),
    ).toEqual([at("home/.local/bin")]);
  });

  it.runIf(isWindows)("other letters, and the long form of the name, are the same folder", () => {
    const own = at("home/work/repo/packages/a/bin");
    expect(
      kept(
        at("home/work/repo/packages/a"),
        own.toUpperCase(),
        own.toLowerCase(),
        `\\\\?\\${own}`,
        at("usr/bin"),
      ),
    ).toEqual([at("usr/bin")]);
  });
});

it.each<Place>([
  ["the home folder", () => at("home")],
  ["a folder above it", () => root],
  ["the whole disk", () => path.parse(root).root],
])("with %s open the person's own programs stay", (_name, open) => {
  const own = [at("home/.local/bin"), at("usr/bin")];
  expect(kept(open(), ...own, "bin")).toEqual(own);
});

it("a home folder that is one repository is no project; the folder that is open in it still is", () => {
  mkdirSync(at("home/.git"));
  const open = at("home/work/plain/packages/b");
  expect(kept(open, at("home/.local/bin"), open)).toEqual([at("home/.local/bin")]);
  rmSync(at("home/.git"), { recursive: true });
});
