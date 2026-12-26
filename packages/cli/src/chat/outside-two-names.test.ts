/**
 * The open folder can be given by a second name: by a link, as `/tmp` and `/var` are on a Mac, or by the short name that Windows
 * keeps, `C:\Work\MYPROJ~1`. It is the same folder, and only what leads out of it is a place outside. The short name is
 * played here, so that the tests hold on every system.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { outsideAsTheShellReads } from "./approval-gate.js";

const names = vi.hoisted(() => ({ long: "", short: "" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const isShort = (place: unknown): place is string =>
    names.short !== "" && typeof place === "string" && place.startsWith(names.short);
  const long = <T>(place: T): T =>
    (isShort(place) ? names.long + place.slice(names.short.length) : place) as T;
  // As on Windows: only the native one gives the long name back.
  const real = (place: string): string => {
    const found = fs.realpathSync(long(place));
    return isShort(place) && found.startsWith(names.long)
      ? names.short + found.slice(names.long.length)
      : found;
  };
  return {
    ...fs,
    realpathSync: Object.assign(real, {
      native: (place: string) => fs.realpathSync.native(long(place)),
    }),
    lstatSync: (place: string, options?: { throwIfNoEntry?: boolean }) =>
      fs.lstatSync(long(place), options as { throwIfNoEntry: true }),
  };
});

const top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-two-names-")));
const long = path.join(top, "the project");
const short = path.join(top, "THEPRO~1");
const linked = path.join(top, "by a link");
mkdirSync(path.join(long, "src"), { recursive: true });
mkdirSync(path.join(top, "beside"));
for (const file of ["a.txt", "b.txt", "src/a.ts", "../beside/x"])
  writeFileSync(path.join(long, file), "1\n");
const kind = process.platform === "win32" ? "junction" : "dir";
symlinkSync(path.join(top, "beside"), path.join(long, "link"), kind);
symlinkSync(long, linked, kind);
Object.assign(names, { long, short });
afterAll(() => rmSync(top, { recursive: true, force: true, maxRetries: 5 }));

const written = (place: string): string => place.replaceAll("\\", "/");
const INSIDE = [
  "cd src && ls",
  "echo $PWD",
  "find . -name '*.ts'",
  "for f in *.txt; do echo $f; done",
  "X=1 && echo $X",
  "cat {a.txt,b.txt}",
  'cat "$PWD/src/a.ts"',
  "DIR=src; ls $DIR",
  "export NAMES=a:./node_modules/.bin && echo ok",
  "find . -type f -not -path './.git/*' | sort | head -3",
  "mkdir -p {new/one,new/two}",
  "cat {a.txt,new/deep/x}",
  `cat "${written(long)}"/{a,b}.txt`,
  `cat "${written(short)}"/{a,b}.txt`,
  `cat "${written(linked)}"/{a,b}.txt`,
];
const OUTSIDE = [
  'cat "$PWD/../beside/x"',
  "cat {a.txt,../beside/x}",
  "cat {a.txt,link/x}",
  "cat l*k/x",
  "cd src && ../../beside/x.sh",
  "for f in link/*; do cat $f; done",
  "mkdir -p {src/new,link/new/one}",
  "cat {a.txt,link/new/deep/x}",
  `cat "${written(short)}"/{a.txt,../beside/x}`,
  `cat "${written(short)}"/{a.txt,link/x}`,
  `cat "${written(top)}"/{THEPRO~2,beside}/x`,
];

describe.each([
  ["started with the short name", short, long],
  ["started with the long name", long, long],
  ["opened by a link", linked, linked],
  ["opened by a link, and its commands start in the real one", linked, long],
])("%s", (_name, root, cwd) => {
  const asRead = (line: string) =>
    outsideAsTheShellReads({ command: "bash", args: ["-c", line], cwd }, root);

  it.each(INSIDE)("stays inside: %s", async (line) => {
    expect(await asRead(line)).toBeUndefined();
  });

  it.each(OUTSIDE)("leads out: %s", async (line) => {
    expect(await asRead(line)).toBeDefined();
  });
});
