/** Paths of ordinary files on Windows, as Git Bash, cmd and PowerShell write them: the check of a command line lets them pass. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { nativeSpelling, windowsSpellings } from "./windows-paths.js";

let root: string;
beforeAll(async () => {
  root = path.join(
    await realpath(await mkdtemp(path.join(tmpdir(), "omega-win-paths-"))),
    "project",
  );
  for (const folder of ["src", "docs", "keys"])
    await mkdir(path.join(root, folder), { recursive: true });
  for (const file of ["package.json", "src/a.ts", "src/b.ts", "docs/c.md", "keys/k"])
    await writeFile(path.join(root, file), "{}\n");
});
afterAll(() => rm(path.dirname(root), { recursive: true, force: true }));

const inspect = (command: string, args: string[]) =>
  new LocalSandbox({
    mode: "local",
    root,
    antiLeak: { forbiddenPaths: ["keys", ".env"] },
  }).inspectCommand({ command, args });
const slashes = () => root.split(path.sep).join("/");
const inGitBash = () => slashes().replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive}`);

describe("ordinary lines", () => {
  it.each([
    "cat ROOT/src/a.ts",
    "cat ROOT/src/*.ts",
    "cat BASH/src/a.ts",
    "cat BASH/src/*.ts",
    "cd BASH && ls && cat src/a.ts",
    "cd BASH/src && cat *.ts",
    "cd ROOT/src && cat a.ts",
    'cat "$PWD"/src/*.ts',
    "cat $PWD/package.json",
    'for f in ROOT/src/*.ts; do cat "$f"; done',
    'for f in BASH/src/*.ts; do cat "$f"; done',
    "for f in src/*.ts; do cat src/${f##*/}; done",
    "cp ROOT/docs/*.md BASH/src/",
    "find BASH/src -name '*.ts'",
    "find BASH -name '*.ts' -not -path '*/k*/*'",
    "echo hi > BASH/src/new.txt",
    'cmd //c "dir /b k*"',
    'rg "k.*" src && cmd //c dir',
    "ls / /tmp /usr/bin",
    "sed 's|/c/|/d/|' docs/c.md",
    "curl -s http://localhost:3000/api/c",
  ])("runs: %s", async (line) => {
    const said = await inspect("bash", [
      "-c",
      line.replaceAll("ROOT", slashes()).replaceAll("BASH", inGitBash()),
    ]);
    expect({ refusal: said.refusal, unresolved: said.unresolved }).toEqual({
      refusal: undefined,
      unresolved: [],
    });
  });

  it
    .runIf(process.platform === "win32")
    .each([
      "dir",
      "dir *",
      "dir /b src\\*.ts",
      "type src\\a.ts",
      "type ROOT\\src\\*",
      'type "ROOT\\package.json"',
      "copy src\\*.ts docs",
      "findstr /s foo *.ts",
      "for %f in (src\\*.ts) do @echo %f",
      "cd %USERPROFILE% && dir",
      "dir /b .e*",
      "type %APPDATA%\\npm\\x",
      "for /f \"tokens=*\" %i in ('dir /b src') do @echo %i",
      "for /f \"tokens=5\" %a in ('netstat -ano ^| findstr :3000') do taskkill /f /pid %a",
      "if exist k* echo yes",
      'findstr /s "k*" *.ts',
    ])("runs in cmd: %s", async (line) => {
    const said = await inspect("cmd", ["/d", "/c", line.replaceAll("ROOT", root)]);
    expect({ refusal: said.refusal, unresolved: said.unresolved }).toEqual({
      refusal: undefined,
      unresolved: [],
    });
  });
});

describe("a program that is started directly", () => {
  it.each([
    ["rg", "k*"],
    ["zip", "-r", "o.zip", "src", "-x", "keys/*"],
    ["tar", "czf", "o.tgz", "--exclude=keys/*", "src"],
    ["npx", "prettier", "--check", "src/**"],
    ["find", "src", "-name", "*.ts", "-not", "-path", "*/node_modules/*"],
    ["ls", "*/package.json"],
    ["cat", "*/a.ts"],
  ])("runs: %s %s %s %s", async (command, ...args) => {
    const said = await inspect(
      command,
      args.filter((each) => each !== undefined),
    );
    expect(said).toEqual({ unresolved: [] });
  });
});

describe("the text of a path", () => {
  it("stays as it is where it names no other folder", () => {
    for (const text of ["C:/work/src", "C:\\work", "src/a.ts", "a", "/usr/bin/x", "/cc/x"])
      expect(windowsSpellings(text, []), text).toMatchObject({ places: [], ownShare: false });
  });
  it.runIf(process.platform !== "win32")("means only itself on other systems", () => {
    for (const text of ["/c/work", "C:/work", "//server/share/x"])
      expect(nativeSpelling(text)).toBe(text);
  });
});
