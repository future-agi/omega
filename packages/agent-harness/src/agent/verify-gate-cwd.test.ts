import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVerifyGate, type VerifyGateFs } from "./verify-gate.js";

// A check that follows `cd` or `pushd` runs in that directory, so it is matched against the entry points of that
// directory, and a directory word is never resolved through a symbolic link. Each case builds a temporary workdir from
// a fixture and asks whether one shell command counts as running a project check.
// The hoisted object keeps the actual module: fixture setup and the recording file system read through `actual`, never
// through the spies, so a spy call is always a call the matcher made.
const fsSpy = vi.hoisted(async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  const names = ["realpathSync", "statSync", "lstatSync", "readdirSync", "readFileSync", "readlinkSync", "existsSync", "accessSync"] as const;
  const spies = names.map((name) => {
    const spy = vi.fn();
    spy.mockImplementation(actual[name] as (...args: unknown[]) => unknown);
    return { name, spy };
  });
  return { actual, spies };
});
vi.mock("node:fs", async () => {
  const { actual, spies } = await fsSpy;
  const replaced: Record<string, unknown> = {};
  for (const { name, spy } of spies) replaced[name] = spy;
  return { ...actual, ...replaced };
});

const actualFs = await (await fsSpy).actual;
const spies = (await fsSpy).spies;
const clearSpies = (): void => { for (const { spy } of spies) spy.mockClear(); };
/** Every spied call since the last clear, as `name(path)`. */
const spiedCalls = (): string[] => spies.flatMap(({ name, spy }) => spy.mock.calls.map((args) => `${name}(${String(args[0])})`));
const spiedPaths = (): string[] => spies.flatMap(({ spy }) => spy.mock.calls.map((args) => String(args[0])));

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
beforeEach(clearSpies);

function scratch(): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "cwd-"));
  roots.push(dir);
  return dir;
}

function populate(root: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(root, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

function workspace(files: Readonly<Record<string, string>>): string {
  const root = scratch();
  populate(root, files);
  return root;
}

const qualifies = (root: string, command: string): boolean =>
  createVerifyGate(root).invokesEntryPoint({ id: "c", name: "shell", arguments: { command } });
const check = (files: Readonly<Record<string, string>>, command: string): boolean => qualifies(workspace(files), command);

const NPM = { "package.json": '{"name":"p","scripts":{"test":"node t.js"}}' };
const MAKE = { Makefile: "test:\n\ttrue\n" };
const RUN = { "tests/run.sh": "#!/bin/sh\ntrue\n" };
const PYTEST = { "pytest.ini": "[pytest]\n" };
const PYSUB = { ...PYTEST, "sub/x": "x\n" };
const EMPTY_SUB = { "sub/.keep": "" };
const SUB_NPM_OTHER = { "sub/package.json": '{"name":"s","scripts":{"build":"x"}}' };

describe("a check after cd is matched against the entry points of that directory", () => {
  it.each([
    ["cd sub && npm test where sub/package.json has no test script", { ...NPM, ...SUB_NPM_OTHER }, "cd sub && npm test"],
    ["pushd sub && pnpm test where sub/package.json has no test script", { ...NPM, ...SUB_NPM_OTHER }, "pushd sub && pnpm test"],
    ["cd sub && make test with no Makefile in sub", { ...MAKE, ...EMPTY_SUB }, "cd sub && make test"],
    ["cd sub && bash tests/run.sh with no runner in sub", { ...RUN, ...EMPTY_SUB }, "cd sub && bash tests/run.sh"],
    ["cd sub && sh tests/run.sh with no runner in sub", { ...RUN, ...EMPTY_SUB }, "cd sub && sh tests/run.sh"]
  ] as const)("%s", (_title, files, command) => { expect(check(files, command)).toBe(false); });
});

describe("entry points found only above the workdir do not count", () => {
  const nested = (): string => {
    const parent = scratch();
    populate(parent, { "package.json": '{"name":"o","scripts":{"test":"node t.js"}}', "pytest.ini": "[pytest]\n" });
    const root = join(parent, "w");
    populate(root, { "sub/.keep": "" });
    return root;
  };
  it.each(["npm test", "cd sub && npm test", "pytest"])("%s with the entry points one level above the workdir", (command) => { expect(qualifies(nested(), command)).toBe(false); });
});

describe("a check keeps its answer in the workdir or a directory with its own entry points", () => {
  it.each([
    ["cd sub && npm test uses the workdir package.json when sub has none", { ...NPM, ...EMPTY_SUB }, "cd sub && npm test", true],
    ["cd sub && npm test uses a sub package.json with a test script", { ...NPM, "sub/package.json": '{"name":"s","scripts":{"test":"node t.js"}}' }, "cd sub && npm test", true],
    ["cd sub && make test with sub/Makefile", { ...MAKE, "sub/Makefile": "test:\n\ttrue\n" }, "cd sub && make test", true],
    ["cd sub && bash tests/run.sh with sub/tests/run.sh", { ...RUN, "sub/tests/run.sh": "#!/bin/sh\ntrue\n" }, "cd sub && bash tests/run.sh", true],
    ["cd sub && pytest with a pytest.ini at the workdir", PYSUB, "cd sub && pytest", true],
    ["npm test at the workdir", NPM, "npm test", true],
    ["cd . && npm test", NPM, "cd . && npm test", true],
    ["make test at the workdir", MAKE, "make test", true],
    ["bash tests/run.sh at the workdir", RUN, "bash tests/run.sh", true],
    ["cd sub && pytest when sub does not exist", PYTEST, "cd sub && pytest", false],
    ["make build && make test", { ...MAKE, "sub/x": "x\n" }, "make build && make test", false]
  ] as const)("%s", (_title, files, command, expected) => { expect(check(files, command)).toBe(expected); });
});

describe("a directory word is never resolved through a link", () => {
  /** A file system that records every path it is asked about and otherwise reads the real one. */
  function spied(): { fs: VerifyGateFs; seen: string[] } {
    const seen: string[] = [];
    const fs: VerifyGateFs = {
      lstat(path) { seen.push(path); try { return actualFs.lstatSync(path); } catch { return undefined; } },
      readdir(path) { seen.push(path); try { return actualFs.readdirSync(path); } catch { return []; } },
      readFile(path) { seen.push(path); return actualFs.readFileSync(path, "utf8"); },
      readlink(path) { seen.push(path); return actualFs.readlinkSync(path); }
    };
    return { fs, seen };
  }

  const outsideOf = (root: string, seen: readonly string[]): string[] => seen.filter((path) => path !== root && !path.startsWith(`${root}/`));
  const shell = (command: string) => ({ id: "c", name: "shell", arguments: { command } });

  /** A workdir with `pytest.ini` and a link that leaves it, reached by `command`. */
  const DEEP = { command: "cd a/b/c/l && pytest", build(root: string, outside: string): void { mkdirSync(join(root, "a/b/c"), { recursive: true }); symlinkSync(outside, join(root, "a/b/c/l")); } };
  const TWO_HOP = { command: "cd x && pytest", build(root: string, outside: string): void { symlinkSync(outside, join(root, "y")); symlinkSync(join(root, "y"), join(root, "x")); } };

  function arrange(link: typeof DEEP): { root: string } {
    const root = workspace(PYTEST);
    const outside = scratch();
    populate(outside, { "marker.txt": "x" });
    link.build(root, outside);
    return { root };
  }

  it("a link deeper than discovery scans is not followed", () => {
    const { root } = arrange(DEEP);
    const { fs, seen } = spied();
    const gate = createVerifyGate(root, { fs });
    seen.length = 0;
    clearSpies();
    expect(gate.invokesEntryPoint(shell(DEEP.command))).toBe(false);
    expect(outsideOf(root, seen)).toEqual([]);
    expect(spiedCalls()).toEqual([]);
  });

  it("a two-hop link is not followed", () => {
    const { root } = arrange(TWO_HOP);
    const { fs, seen } = spied();
    const gate = createVerifyGate(root, { fs });
    seen.length = 0;
    clearSpies();
    expect(gate.invokesEntryPoint(shell(TWO_HOP.command))).toBe(false);
    expect(outsideOf(root, seen)).toEqual([]);
    expect(spiedCalls()).toEqual([]);
  });

  it.each([DEEP, TWO_HOP])("$command with the default file system touches no path outside the workdir", (link) => {
    const { root } = arrange(link);
    const gate = createVerifyGate(root);
    clearSpies();
    expect(gate.invokesEntryPoint(shell(link.command))).toBe(false);
    expect(spiedPaths().filter((path) => path !== root && !path.startsWith(`${root}/`))).toEqual([]);
  });

  it("a link that stays inside the workdir is refused too", () => {
    const root = workspace(PYSUB);
    symlinkSync(join(root, "sub"), join(root, "alias"));
    expect(qualifies(root, "cd alias && pytest")).toBe(false);
  });

  it("a word that walks up out of the workdir is refused without reading anything", () => {
    const root = workspace(PYSUB);
    const { fs, seen } = spied();
    const gate = createVerifyGate(root, { fs });
    seen.length = 0;
    expect(gate.invokesEntryPoint({ id: "c", name: "shell", arguments: { command: "cd sub/../.. && pytest" } })).toBe(false);
    expect(outsideOf(root, seen)).toEqual([]);
  });
});

describe("pytest no-run spellings do not qualify", () => {
  it.each([
    "pytest --collectonly",
    "pytest -VV",
    "pytest --funcargs",
    "pytest --collect-on",
    "pytest --fixt",
    "pytest --cov",
    "PYTEST_ADDOPTS=--cov pytest",
    "PYTEST_ADDOPTS=--collectonly pytest -q",
    "python -m pytest --collectonly"
  ])("%s", (command) => { expect(check(PYTEST, command)).toBe(false); });

  it.each([
    "pytest -v",
    "pytest -x"
  ])("%s keeps qualifying", (command) => { expect(check(PYTEST, command)).toBe(true); });
});

describe("quoted substitutions and listing commands do not qualify", () => {
  const TOX = { "tox.ini": "[tox]\n" };
  const CARGO = { "Cargo.toml": '[package]\nname="x"\n' };
  it.each([
    ["pytest \"`echo --co`\"", PYTEST],
    ["pytest {--co,}", PYTEST],
    ["cargo --list test", CARGO],
    ["tox list", TOX],
    ["pytest -k \"a b\"", PYTEST],
    ["make --dry test", MAKE]
  ] as const)("%s", (command, files) => { expect(check(files, command)).toBe(false); });

  it.each([
    ["make test", MAKE],
    ["tox", TOX],
    ["cargo test", CARGO]
  ] as const)("%s keeps qualifying", (command, files) => { expect(check(files, command)).toBe(true); });
});

describe("a path named after cd is checked for grader links from that directory", () => {
  /** A workdir with `pytest.ini` and a link at `linkPath` that points at a second scratch directory holding `x.py`. */
  function linked(dirName: string, linkPath: string): { root: string; grader: string } {
    const root = workspace({ ...PYTEST, [`${dirName}/.keep`]: "" });
    const grader = scratch();
    populate(grader, { "x.py": "x\n" });
    symlinkSync(grader, join(root, linkPath));
    return { root, grader };
  }
  const run = (root: string, grader: string, command: string): boolean =>
    createVerifyGate(root, { graderPaths: [grader] }).invokesEntryPoint({ id: "c", name: "shell", arguments: { command } });

  it.each([
    "cd a && pytest lnk",
    "cd a && pytest lnk/x.py",
    "cd a && python -m pytest lnk",
    "cd a && pytest --rootdir=lnk"
  ])("%s", (command) => {
    const { root, grader } = linked("a", "a/lnk");
    expect(run(root, grader, command)).toBe(false);
  });

  it("cd x && pytest y", () => {
    const { root, grader } = linked("x", "x/y");
    expect(run(root, grader, "cd x && pytest y")).toBe(false);
  });

  it.each([
    ["pytest a/lnk", false],
    ["cd a && pytest", false],
    ["pytest", false]
  ] as const)("%s with a link in a/", (command, expected) => {
    const { root, grader } = linked("a", "a/lnk");
    expect(run(root, grader, command)).toBe(expected);
  });
});

describe("pytest addopts overrides that run no tests do not qualify", () => {
  it.each([
    "pytest -o addopts=--collect-only",
    "pytest -o addopts=-V",
    "pytest -oaddopts=--co",
    "pytest --override-ini=addopts=--co",
    "python -m pytest -o addopts=--markers",
    "pytest -o \"addopts=--co -q\"",
    "PYTEST_ADDOPTS=\"-o addopts=--co\" pytest",
    "pytest --override-ini addopts=--fixtures"
  ])("%s", (command) => { expect(check(PYTEST, command)).toBe(false); });

  it.each([
    "pytest -o log_cli=true",
    "pytest -o addopts=-q",
    "pytest -o \"addopts=-q -x\""
  ])("%s is outside the allowlist", (command) => { expect(check(PYTEST, command)).toBe(false); });
});

describe("tox option clusters and abbreviations that list do not qualify", () => {
  const TOX = { "tox.ini": "[tox]\n" };
  it.each([
    "tox -qa",
    "tox -av",
    "tox -lv",
    "tox -ql",
    "tox -vl",
    "tox --listenvs-a",
    "tox --show",
    "tox --showconf",
    "tox -q",
    "tox -v"
  ])("%s", (command) => { expect(check(TOX, command)).toBe(false); });

  it.each([
    "tox -e py311",
    "tox -e lint"
  ])("%s keeps qualifying", (command) => { expect(check(TOX, command)).toBe(true); });
});

describe("make reads its first makefile and directory abbreviations do not qualify", () => {
  const SUB_BUILD = { ...MAKE, "sub/Makefile": "build:\n\ttrue\n" };
  it.each([
    ["make --dir=sub test", SUB_BUILD],
    ["make --dir sub test", SUB_BUILD],
    ["make --di=sub test", SUB_BUILD],
    ["make --debug test", MAKE],
    ["make test", { GNUmakefile: "build:\n\ttrue\n", Makefile: "test:\n\ttrue\n" }],
    ["cd sub && make test", { ...MAKE, "sub/GNUmakefile": "build:\n\ttrue\n", "sub/Makefile": "test:\n\ttrue\n" }]
  ] as const)("%s", (command, files) => { expect(check(files, command)).toBe(false); });

  it.each([
    ["make test", { GNUmakefile: "test:\n\ttrue\n", Makefile: "build:\n\ttrue\n" }],
    ["make test", { GNUmakefile: "test:\n\ttrue\n" }]
  ] as const)("%s keeps qualifying with %j", (command, files) => { expect(check(files, command)).toBe(true); });
});
