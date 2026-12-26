/**
 * What `$PATH` stands for is no place that a line names, however its folders are spelled: with a blank or a comma, with a slash
 * at the end, on another drive. A folder of its own beside `$PATH`, and a place made of it, still count.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { outsideAsTheShellReads } from "./approval-gate.js";

const top = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-programs-")));
const root = path.join(top, "project");
for (const folder of ["project/src", "beside"])
  mkdirSync(path.join(top, folder), { recursive: true });
for (const file of ["project/a.txt", "project/b.txt", "beside/x"])
  writeFileSync(path.join(top, file), "1\n");
afterAll(() => rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
afterEach(() => vi.unstubAllEnvs());

const isWindows = process.platform === "win32";
const PATHS: Record<string, string[]> = isWindows
  ? {
      "as a new computer has it": [
        "C:\\Windows\\System32\\",
        "C:\\Program Files\\Git\\cmd",
        "C:\\Windows",
      ],
      "folders on other drives": [
        "D:\\Program Files (x86)\\nodejs\\",
        "C:\\Users\\me\\bin",
        "e:\\tools,new\\bin",
      ],
      "written with slashes": ["D:/a/node/bin/", "C:/tools", "E:/z"],
      "folders on a share": ["\\\\server\\share\\bin\\", "C:\\Windows"],
      "one folder": ["D:\\tools\\bin\\"],
      "folders below one letter": [
        `${root[0]}:\\w\\tools\\bin`,
        `${root[0]}:\\a\\_tool\\`,
        "D:\\a\\b",
      ],
      "signs that echo reads": ["C:\\Program Files\\nodejs\\", "C:\\tools\\new"],
      "places of Git Bash": [
        `${root[0]}:\\mnt\\d\\bin`,
        `${root[0]}:\\cygdrive\\e`,
        `${root[0]}:\\tmp\\bin`,
      ],
    }
  : {
      plain: ["/usr/local/bin", "/usr/bin", "/bin"],
      "a slash at the end": ["/usr/local/bin/", "/usr/bin/", "/bin"],
      "a blank first": ["/Users/me/Library/Application Support/Code/bin", "/usr/bin"],
      "a comma and an equals sign": ["/opt/x,y=/z/bin", "/usr/bin"],
      "brackets and an at sign": ["/opt/a (b)/bin/", "/opt/homebrew/opt/python@3.12/bin", "/bin"],
      "two slashes": ["/opt//a/bin", "/usr/bin"],
      "one folder": ["/usr/bin/"],
    };

const asRead = (line: string, opened = root) =>
  outsideAsTheShellReads({ command: "bash", args: ["-c", line] }, opened);

const NO_PLACE = [
  "export PATH=$PATH:./node_modules/.bin && npm test",
  "PATH=$PATH git status",
  "FOO=$PATH git status",
  "PATH=.:$PATH git status",
  "PATH=$PWD/node_modules/.bin:$PATH npm test",
  'PATH="$PWD/node_modules/.bin:$PATH" git commit -m x',
  'PATH="$PATH:$PWD/bin" npm test',
  'PATH="$PWD/bin${PATH:+:$PATH}" npm test',
  'echo "$PATH"',
  'echo "PATH=$PATH"',
  "for d in $PATH; do echo $d; done",
];
const A_PLACE = [
  "PATH=../beside:$PATH git status",
  'PATH="$PWD/../beside:$PATH" npm test',
  "PATH=/elsewhere/bin:$PATH npm test",
  'PATH=$PATH cat "$PWD/../beside/x"',
  "PATH=$PATH git diff --no-index {a.txt,../beside/x}",
  "P=../beside; PATH=$P; cat $PATH/x",
  "cat {a.txt,/omega-program-folder}",
  ...(isWindows ? [] : ['cat "${PATH%%:*}/tool"', 'cat "${PATH%%/bin*}/x"']),
];

describe.each(Object.entries(PATHS))("$PATH: %s", (_name, folders) => {
  it.each(NO_PLACE)("names no place: %s", async (line) => {
    vi.stubEnv("PATH", folders.join(path.delimiter));
    expect(await asRead(line)).toBeUndefined();
  });

  it.each(A_PLACE)("still names one: %s", async (line) => {
    vi.stubEnv("PATH", folders.join(path.delimiter));
    expect(await asRead(line)).toBeDefined();
  });

  it.runIf(isWindows)("the letters of the open folder may be small ones", async () => {
    vi.stubEnv("PATH", folders.join(path.delimiter));
    for (const opened of [root.toLowerCase(), root[0]!.toLowerCase() + root.slice(1)]) {
      for (const line of NO_PLACE)
        expect([line, await asRead(line, opened)]).toEqual([line, undefined]);
      for (const line of A_PLACE)
        expect([line, await asRead(line, opened)]).not.toEqual([line, undefined]);
    }
  });
});

it.skipIf(isWindows)(
  "a `..` behind a link in $PATH goes up from where the link leads",
  async () => {
    mkdirSync(path.join(top, "beside", "deep"));
    symlinkSync("../beside/deep", path.join(root, "link"));
    vi.stubEnv("PATH", `${root}/link:/usr/bin`);
    expect(await asRead("P=$PATH; cat ${P%%:*}/../x")).toBe(path.join(top, "beside", "x"));
  },
);

it("a place made of the only folder in $PATH is told by its real name", async () => {
  const folder = isWindows ? "D:\\my tools\\new,bin" : "/opt/my tools/new,bin";
  vi.stubEnv("PATH", `${folder}${path.sep}`);
  expect(await asRead("X=$PATH; cat $X/x")).toBe(path.join(folder, "x"));
  expect(await asRead("X=$PATH; cat $X/../x")).toBe(path.join(folder, "..", "x"));
});
