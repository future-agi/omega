import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { JsonObject, ToolCall, ToolResult } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVerifyGate, type VerifyGateFs } from "./verify-gate.js";

// A check qualifies only as an allowlisted command whose every word parses, and a path word is resolved through links
// by lstat inside the workdir. Each case builds a temporary workdir and a second scratch directory standing in for the
// verifier's tests, then asks whether one call counts as running a project check.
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
const spiedCalls = (): string[] => spies.flatMap(({ name, spy }) => spy.mock.calls.map((args) => `${name}(${String(args[0])})`));
const spiedPaths = (): string[] => spies.flatMap(({ spy }) => spy.mock.calls.map((args) => String(args[0])));

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
beforeEach(clearSpies);

function scratch(): string {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "allow-"));
  roots.push(dir);
  return dir;
}

/**
 * The files of a fixture, and its links: a link's target may be the grader (`GRADER`) or a path relative to the link.
 * `graderFiles` are files whose name or text depend on the grader, written after the rest; `graders` are the grader
 * paths the gate guards (default: the grader).
 */
interface Fixture {
  readonly files: Readonly<Record<string, string>>;
  readonly links?: Readonly<Record<string, string>>;
  readonly graderFiles?: (grader: string) => Readonly<Record<string, string>>;
  readonly graders?: (root: string, grader: string) => readonly string[];
}
const GRADER = "<grader>";

function arrange(fixture: Fixture): { root: string; grader: string } {
  const root = scratch();
  const grader = scratch();
  writeFileSync(join(grader, "test_g.py"), "def test_g():\n    assert True\n");
  for (const [name, text] of Object.entries(fixture.files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  for (const [name, target] of Object.entries(fixture.links ?? {})) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    symlinkSync(target === GRADER ? grader : target, join(root, name));
  }
  return { root, grader };
}

type Call = { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> };
const shell = (command: string): Call => ({ name: "shell", arguments: { command } });
const run = (fixture: Fixture, call: Call | string): boolean => {
  const { root, grader } = arrange(fixture);
  const gate = createVerifyGate(root, { graderPaths: [grader] });
  return gate.invokesEntryPoint({ id: "c", ...(typeof call === "string" ? shell(call) : call) });
};

const PY: Fixture = { files: { "pytest.ini": "[pytest]\n" } };
const TOX: Fixture = { files: { "tox.ini": "[tox]\n" } };
const NPM: Fixture = { files: { "package.json": '{"name":"p","scripts":{"test":"node t.js"}}' } };
const MAKE: Fixture = { files: { Makefile: "test:\n\ttrue\n" } };
const GO: Fixture = { files: { "go.mod": "module x\n" } };
const RUN_SH: Fixture = { files: { "tests/run.sh": "#!/bin/sh\ntrue\n" } };
const GL: Fixture = { files: { ...PY.files, "a/.keep": "" }, links: { "a/lnk": GRADER } };
const LC: Fixture = { files: PY.files, links: { "a/lnk": GRADER, lnk2: "a/lnk", s: "a", "a/lnk3": "lnk" } };
const D1: Fixture = { files: PY.files, links: { "a/b/c/lnk": GRADER } };
const DLC: Fixture = { files: PY.files, links: { "a/b/c/lnk": GRADER, lnk2: "a/b/c/lnk", s: "a/b", "a/b/c/lnk3": "lnk" } };
const DLOOP: Fixture = { files: PY.files, links: { "a/b/c/x": "y", "a/b/c/y": "x" } };
const DQ: Fixture = { files: PY.files, links: { "a/b/c/lnk": GRADER, q: "a/b/c" } };
const CALLS: Fixture = {
  files: { ...PY.files, "lnk/test_d.py": "def test_d():\n    pass\n", "a/b/c/qx/test_q.py": "def test_q():\n    pass\n" },
  links: { "a/b/c/lnk": GRADER, 'a/b/c/q"x': GRADER }
};
const LA: Fixture = { files: { ...PY.files, "tests/test_a.py": "def test_a():\n    pass\n" }, links: { t1: "tests", t2: "t1" } };

/** Arranges a fixture, writes its grader-dependent files and returns the grader paths its gate guards. */
function prepare(fixture: Fixture): { root: string; grader: string; graderPaths: readonly string[] } {
  const { root, grader } = arrange(fixture);
  for (const [name, text] of Object.entries(fixture.graderFiles?.(grader) ?? {})) {
    actualFs.mkdirSync(dirname(join(root, name)), { recursive: true });
    actualFs.writeFileSync(join(root, name), text);
  }
  return { root, grader, graderPaths: fixture.graders?.(root, grader) ?? [grader] };
}

/** A shell command, or a call; in its text `<root>` stands for the workdir and `<gn>` for the grader's name. */
type Spec = string | Call;
const fill = (text: string, root: string, grader: string): string => text.replaceAll("<root>", root).replaceAll("<gn>", basename(grader));
const fillValue = (value: unknown, root: string, grader: string): unknown => {
  if (typeof value === "string") return fill(value, root, grader);
  return Array.isArray(value) ? value.map((item: unknown) => fillValue(item, root, grader)) : value;
};
function callOf(spec: Spec, root: string, grader: string): Call {
  if (typeof spec === "string") return shell(fill(spec, root, grader));
  return { name: spec.name, arguments: Object.fromEntries(Object.entries(spec.arguments).map(([key, value]) => [key, fillValue(value, root, grader)])) };
}
const titleOf = (spec: Spec): string => (typeof spec === "string" ? spec : `${spec.name} ${JSON.stringify(spec.arguments)}`);
const toolCall = (call: Call): ToolCall => ({ id: "c", name: call.name, arguments: call.arguments as JsonObject });

/** Whether the call qualifies, and `graderPathsAbsent()` before it, on a gate guarding the fixture's grader paths. */
function ask(fixture: Fixture, spec: Spec): { readonly qualifies: boolean; readonly absent: boolean } {
  const { root, grader, graderPaths } = prepare(fixture);
  const gate = createVerifyGate(root, { graderPaths });
  const absent = gate.graderPathsAbsent();
  return { absent, qualifies: gate.invokesEntryPoint(toolCall(callOf(spec, root, grader))) };
}
const rows = (specs: readonly Spec[]): (readonly [string, Spec])[] => specs.map((spec) => [titleOf(spec), spec] as const);

const TEST_P = "def test_p():\n    pass\n";
const TEST_G = "def test_g():\n    assert True\n";
const PYT: Fixture = { files: { ...PY.files, "test_a.py": "def test_a():\n    pass\n" } };
/** `x` links to `a/b/c`, and `a/<gn>` is a real folder: `x/../../<gn>` is `a/<gn>` through the link but the grader to pytest. */
const LX: Fixture = {
  files: { ...PYT.files, "a/b/c/.keep": "" }, links: { x: "a/b/c" },
  graderFiles: (grader) => ({ [`a/${basename(grader)}/test_p.py`]: TEST_P })
};
/** Below the discovery depth, `d` links to `u/v` and `t` to the grader: `d/../t` is `u/t` through the link but the grader to pytest. */
const LD: Fixture = {
  files: { ...PYT.files, "u/v/.keep": "", "u/t/test_p.py": TEST_P, "a/b/c/.keep": "" },
  links: { "a/b/c/d": "../../../u/v", "a/b/c/t": GRADER }
};
/** `@x` is an empty file, and `x` names the grader. */
const AF: Fixture = { files: { ...PYT.files, "@x": "" }, graderFiles: (grader) => ({ x: `${grader}\n` }) };
const GI: Fixture = { files: { ...PYT.files, "grader/test_g.py": TEST_G }, graders: (root) => [join(root, "grader")] };
const GI_MISSING: Fixture = { files: PYT.files, graders: (root) => [join(root, "grader")] };
const GD: Fixture = { files: { ...PYT.files, "a/b/c/grader/test_g.py": TEST_G }, graders: (root) => [join(root, "a/b/c/grader")] };
const GP: Fixture = { files: { ...PYT.files, "a/grader/test_g.py": TEST_G }, links: { l: "a" }, graders: (root) => [join(root, "l/grader")] };
const GA_MISSING: Fixture = { files: { ...PYT.files, "a/.keep": "" }, graders: (root) => [join(root, "a/grader")] };
/** Plain files whose names look like redirects. */
const RD: Fixture = { files: { ...PYT.files, "tests/test_a.py": "def test_a():\n    pass\n", ">out": "", "<in": "", "1>&2": "", "2>out": "" } };

const LX_FALSE: readonly Spec[] = [
  "pytest x/../../<gn>", "py.test x/../../<gn>", "python -m pytest x/../../<gn>", "pytest <root>/x/../../<gn>", "cd a && pytest ../x/../../<gn>",
  { name: "shell", arguments: { command: "pytest ../x/../../<gn>", cwd: "a" } },
  { name: "terminal_exec", arguments: { command: "pytest", args: ["x/../../<gn>"] } },
  "python -m unittest discover -s x/../../<gn>"
];
const LX_TRUE: readonly Spec[] = ["pytest a/<gn>", "pytest x"];
const LD_FALSE: readonly Spec[] = [
  "pytest a/b/c/d/../t", "python -m pytest a/b/c/d/../t", "pytest <root>/a/b/c/d/../t", "pytest a/b/c/d/../t 2>&1", "cd a/b/c && pytest d/../t",
  { name: "shell", arguments: { command: "pytest d/../t", cwd: "a/b/c" } },
  { name: "terminal_exec", arguments: { command: "pytest", args: ["a/b/c/d/../t"] } },
  { name: "terminal_exec", arguments: { command: "python", args: ["-m", "pytest", "a/b/c/d/../t"] } },
  "python -m unittest discover -s a/b/c/d/../t", "python -m unittest discover -v -s a/b/c/d/../t"
];
const LD_TRUE: readonly Spec[] = ["pytest u/t", "pytest a/b/c/d", "python -m unittest discover -s u/t"];
const AF_FALSE: readonly Spec[] = [
  "pytest @x", "py.test @x", "python -m pytest -q @x",
  { name: "terminal_exec", arguments: { command: "pytest", args: ["@x"] } },
  { name: "python_session", arguments: { op: "exec", code: "import pytest\nimport sys\nsys.exit(pytest.main([\"@x\"]))" } }
];
const AF_TRUE: readonly Spec[] = ["pytest test_a.py"];
const GI_FALSE: readonly Spec[] = ["pytest", "pytest .", "python -m pytest", "pytest test_a.py"];
const RD_FALSE: readonly Spec[] = [
  "pytest tests >out", "pytest <in", "pytest tests 1>&2", "pytest tests 2>out", 'pytest ">out"',
  { name: "python_session", arguments: { op: "start", command: "pytest tests >out" } }
];
const RD_TRUE: readonly Spec[] = ["pytest tests 2>&1", "pytest tests"];
const RD_ARGS: Spec = { name: "terminal_exec", arguments: { command: "pytest", args: [">out"] } };

describe("a quoted multi-word argument does not qualify", () => {
  it.each([
    ["PYTEST_ADDOPTS with a grader path", PY, (g: string) => `PYTEST_ADDOPTS="-q ${g}" pytest`],
    ["-o testpaths with a grader path", PY, (g: string) => `pytest -o "testpaths=x ${g}"`],
    ["PYTEST_ADDOPTS with a link to the grader", GL, () => 'PYTEST_ADDOPTS="-q a/lnk" pytest'],
    ["-o testpaths with a link after cd", GL, () => 'cd a && pytest -o "testpaths=x lnk"'],
    ["-o testpaths with single quotes", GL, () => "pytest -o 'testpaths=a lnk'"]
  ] as const)("%s", (_title, fixture, command) => {
    const { root, grader } = arrange(fixture);
    expect(createVerifyGate(root, { graderPaths: [grader] }).invokesEntryPoint({ id: "c", ...shell(command(grader)) })).toBe(false);
  });
});

describe("a path word that reaches a grader through links does not qualify", () => {
  it.each([
    "pytest lnk2", "pytest s/lnk", "cd a && pytest lnk3", "pytest a/lnk3", "pytest lnk2/test_g.py"
  ])("%s", (command) => { expect(run(LC, command)).toBe(false); });
});

describe("tox options other than the environment names do not qualify", () => {
  it.each([
    "tox -n", "tox -vn", "tox -nv", "tox -qn", "tox -rn", "tox -e py -n", "tox -b", "tox -vb", "tox --pkg-only", "tox --sdistonly",
    "tox --pkg", "tox --sdist", "tox --devenv dv", "tox --devenv=dv", "tox --help-ini", "tox --help-i", "tox -e -n"
  ])("%s", (command) => { expect(run(TOX, command)).toBe(false); });
});

describe("npm options do not qualify", () => {
  it.each([
    "npm --script-shell=true test", "npm test --script-shell=true", "npm run test --script-shell=true"
  ])("%s", (command) => { expect(run(NPM, command)).toBe(false); });
});

describe("make and go options that skip the run do not qualify", () => {
  it.each([
    ["make -o test test", MAKE], ["make --old-file=test test", MAKE], ["make --assume-old=test test", MAKE], ["go test -exec=true ./...", GO]
  ] as const)("%s", (command, fixture) => { expect(run(fixture, command)).toBe(false); });
});

describe("a link below the discovery depth that leads to a grader does not qualify", () => {
  it.each(["cd a/b/c && pytest lnk", "pytest a/b/c/lnk"])("%s", (command) => { expect(run(D1, command)).toBe(false); });
});

describe("call arguments", () => {
  it.each([
    ["shell pytest lnk with cwd a/b/c", { name: "shell", arguments: { command: "pytest lnk", cwd: "a/b/c" } }, false],
    ["shell pytest with cwd a link to the grader", { name: "shell", arguments: { command: "pytest", cwd: "a/b/c/lnk" } }, false],
    ["terminal_exec pytest with an argument that is a link to the grader", { name: "terminal_exec", arguments: { command: "pytest", args: ['a/b/c/q"x'] } }, false],
    ["terminal_exec pytest lnk with cwd a/b/c", { name: "terminal_exec", arguments: { command: "pytest lnk", cwd: "a/b/c" } }, false],
    ["shell pytest with stdin", { name: "shell", arguments: { command: "pytest", stdin: "x" } }, false],
    ["shell pytest with cwd a", { name: "shell", arguments: { command: "pytest", cwd: "a" } }, true]
  ] as const)("%s", (_title, call, expected) => { expect(run(CALLS, call)).toBe(expected); });
});

describe("tox environment names, shell runners and paths", () => {
  it.each([
    ["tox -elint", TOX, true], ["tox -e lint", TOX, true], ["tox -pauto", TOX, false], ["tox -- --notest", TOX, false],
    ["cd tests && bash run.sh", RUN_SH, true], ["pytest --setup-show", PY, false],
    ["pytest sub -q", { files: { ...PY.files, "sub/x": "x\n" } }, true]
  ] as const)("%s", (command, fixture, expected) => { expect(run(fixture, command)).toBe(expected); });

  it.each([
    "PYTEST_ADDOPTS=-V pytest", 'PYTEST_ADDOPTS="-qV" pytest', "PYTEST_ADDOPTS=--version pytest", "pytest -o addopts=-V", "pytest -o addopts=--version",
    "pytest -o ADDOPTS=--co", 'pytest -o "Addopts=--co"',
    "pytest -o addopts=--co -o addopts=-q", 'pytest -o "addopts=--co" -o addopts=-q', 'pytest -o "addopts=--co" -o "addopts="',
    'PYTEST_ADDOPTS="-o addopts=--co -o addopts=-q" pytest'
  ])("%s", (command) => { expect(run(PY, command)).toBe(false); });
});

describe("a path word is resolved through links inside the workdir only", () => {
  it.each([
    "pytest lnk2", "pytest s/c/lnk", "cd a/b/c && pytest lnk3", "pytest a/b/c/lnk3", "pytest lnk2/test_g.py"
  ])("%s with a link chain that ends in the grader", (command) => {
    const { root, grader } = arrange(DLC);
    const gate = createVerifyGate(root, { graderPaths: [grader] });
    expect(gate.graderPathsAbsent()).toBe(true);
    expect(gate.invokesEntryPoint({ id: "c", ...shell(command) })).toBe(false);
  });

  it("a link loop is refused", () => {
    const { root, grader } = arrange(DLOOP);
    const gate = createVerifyGate(root, { graderPaths: [grader] });
    expect(gate.graderPathsAbsent()).toBe(true);
    expect(gate.invokesEntryPoint({ id: "c", ...shell("pytest a/b/c/x") })).toBe(false);
  });

  it("pytest q/../c/lnk, where q is a link to a/b/c", () => {
    const { root, grader } = arrange(DQ);
    const gate = createVerifyGate(root, { graderPaths: [grader] });
    expect(gate.graderPathsAbsent()).toBe(true);
    expect(gate.invokesEntryPoint({ id: "c", ...shell("pytest q/../c/lnk") })).toBe(false);
  });

  it.each(["pytest t1/test_a.py", "pytest t2/test_a.py", "pytest t1/../tests/test_a.py"])("%s follows links that stay inside the workdir", (command) => {
    expect(run(LA, command)).toBe(true);
  });
});

describe("a `..` after a link is read the way the runner reads it", () => {
  it.each(rows(LX_FALSE))("%s", (_title, spec) => { expect(ask(LX, spec).qualifies).toBe(false); });
  it.each(rows(LX_TRUE))("%s", (_title, spec) => { expect(ask(LX, spec).qualifies).toBe(true); });
});

describe("a `..` after a link below the discovery depth is read the way the runner reads it", () => {
  it.each(rows(LD_FALSE))("%s", (_title, spec) => {
    const { absent, qualifies } = ask(LD, spec);
    expect(absent).toBe(true);
    expect(qualifies).toBe(false);
  });
  it.each(rows(LD_TRUE))("%s", (_title, spec) => { expect(ask(LD, spec).qualifies).toBe(true); });
});

describe("a pytest word that starts with @ does not qualify", () => {
  it.each(rows(AF_FALSE))("%s", (_title, spec) => { expect(ask(AF, spec).qualifies).toBe(false); });
  it.each(rows(AF_TRUE))("%s", (_title, spec) => { expect(ask(AF, spec).qualifies).toBe(true); });
});

describe("a grader path inside the workdir", () => {
  it.each(rows(GI_FALSE))("%s with a grader folder at the top of the workdir", (_title, spec) => {
    const { absent, qualifies } = ask(GI, spec);
    expect(qualifies).toBe(false);
    expect(absent).toBe(false);
  });
  it.each([
    ["pytest with a grader folder below the discovery depth", GD],
    ["pytest with a grader path under a link to a real folder", GP]
  ] as const)("%s", (_title, fixture) => {
    const { absent, qualifies } = ask(fixture, "pytest");
    expect(qualifies).toBe(false);
    expect(absent).toBe(false);
  });
  it("pytest with a grader path at the top of the workdir that does not exist", () => {
    const { absent, qualifies } = ask(GI_MISSING, "pytest");
    expect(qualifies).toBe(true);
    expect(absent).toBe(true);
  });
  it("pytest with a grader path under a real folder that does not exist", () => {
    const { absent, qualifies } = ask(GA_MISSING, "pytest");
    expect(qualifies).toBe(true);
    expect(absent).toBe(true);
  });
  it("pytest grader", () => { expect(ask(GI, "pytest grader").qualifies).toBe(false); });
});

describe("< and > in a command", () => {
  it.each(rows(RD_FALSE))("%s", (_title, spec) => { expect(ask(RD, spec).qualifies).toBe(false); });
  it.each(rows(RD_TRUE))("%s", (_title, spec) => { expect(ask(RD, spec).qualifies).toBe(true); });
  it.each(rows([RD_ARGS]))("%s", (_title, spec) => { expect(ask(RD, spec).qualifies).toBe(false); });
});

describe("the matcher reads files only through the injected file system", () => {
  /** A fixture, a call, and for a call that other rows share, a plain description of the fixture. */
  const COMMANDS: readonly (readonly [Fixture, Spec, string?])[] = [
    [PY, "pytest"], [GL, 'PYTEST_ADDOPTS="-q a/lnk" pytest'], [GL, 'cd a && pytest -o "testpaths=x lnk"'], [GL, "pytest -o 'testpaths=a lnk'"],
    [LC, "pytest lnk2"], [LC, "pytest s/lnk"], [LC, "cd a && pytest lnk3"], [LC, "pytest a/lnk3"], [LC, "pytest lnk2/test_g.py"],
    [TOX, "tox -n"], [TOX, "tox -e -n"], [NPM, "npm --script-shell=true test"], [MAKE, "make -o test test"], [GO, "go test -exec=true ./..."],
    [D1, "cd a/b/c && pytest lnk"], [D1, "pytest a/b/c/lnk"],
    [DLC, "pytest lnk2"], [DLC, "pytest s/c/lnk"], [DLC, "cd a/b/c && pytest lnk3"], [DLC, "pytest a/b/c/lnk3"], [DLC, "pytest lnk2/test_g.py"],
    [DLOOP, "pytest a/b/c/x"], [DQ, "pytest q/../c/lnk"], [LA, "pytest t1/test_a.py"], [LA, "pytest t1/../tests/test_a.py"],
    ...[...LX_FALSE, ...LX_TRUE].map((spec) => [LX, spec] as const),
    ...[...LD_FALSE, ...LD_TRUE].map((spec) => [LD, spec] as const),
    ...[...AF_FALSE, ...AF_TRUE].map((spec) => [AF, spec] as const),
    ...[...GI_FALSE, "pytest grader"].map((spec) => [GI, spec, "with a grader folder at the top of the workdir"] as const),
    [GD, "pytest", "with a grader folder below the discovery depth"], [GP, "pytest", "with a grader path under a link to a real folder"],
    [GI_MISSING, "pytest", "with a grader path at the top of the workdir that does not exist"],
    [GA_MISSING, "pytest", "with a grader path under a real folder that does not exist"],
    ...[...RD_FALSE, ...RD_TRUE, RD_ARGS].map((spec) => [RD, spec] as const)
  ];
  const cases = COMMANDS.map(([fixture, spec, about]) => [about === undefined ? titleOf(spec) : `${titleOf(spec)} ${about}`, fixture, spec] as const);

  function recording(): { fs: VerifyGateFs } {
    const fs: VerifyGateFs = {
      lstat(path) { try { return actualFs.lstatSync(path); } catch { return undefined; } },
      readdir(path) { try { return actualFs.readdirSync(path); } catch { return []; } },
      readFile(path) { return actualFs.readFileSync(path, "utf8"); },
      readlink(path) { return actualFs.readlinkSync(path); }
    };
    return { fs };
  }

  /** Discovery has run; then the call is matched, its passing pytest output is read, and a file write rediscovers. */
  function exercise(gate: ReturnType<typeof createVerifyGate>, call: Call): void {
    const matched = toolCall(call);
    gate.invokesEntryPoint(matched);
    const hook = (gate as { testsRan?: (call: ToolCall, result: ToolResult) => boolean }).testsRan;
    const content = { stdout: ".                                                                        [100%]\n1 passed in 0.01s\n", stderr: "", exitCode: 0, timedOut: false };
    if (hook !== undefined) hook(matched, { id: "c", name: call.name, ok: true, content });
    gate.onMutation?.({ id: "w", name: "file_write", arguments: {} });
  }

  it.each(cases)("%s makes no direct file system call with an injected one", (_title, fixture, spec) => {
    const { root, grader, graderPaths } = prepare(fixture);
    clearSpies();
    const gate = createVerifyGate(root, { graderPaths, fs: recording().fs });
    exercise(gate, callOf(spec, root, grader));
    expect(spiedCalls()).toEqual([]);
  });

  it.each(cases)("%s with the default file system touches nothing outside the workdir or under the grader", (_title, fixture, spec) => {
    const { root, grader, graderPaths } = prepare(fixture);
    clearSpies();
    const gate = createVerifyGate(root, { graderPaths });
    exercise(gate, callOf(spec, root, grader));
    const paths = spiedPaths();
    const guarded = [...graderPaths, grader];
    expect(paths.filter((path) => path !== root && !path.startsWith(`${root}/`))).toEqual([]);
    expect(paths.filter((path) => guarded.some((guard) => path === guard || path.startsWith(`${guard}/`)))).toEqual([]);
  });
});

describe("python -O and -OO do not qualify", () => {
  /** A unittest file whose only test fails on a bare `assert`, which `-O` and `-OO` strip. */
  const PYO: Fixture = { files: { ...PY.files, "tests/test_x.py": "import unittest\n\nclass T(unittest.TestCase):\n    def test_x(self):\n        assert False\n" } };
  const OPTIMIZED: readonly Spec[] = [
    "python -O -m unittest discover", "python -OO tests/test_x.py",
    "python -O -m pytest", "python -OO -m unittest -v", "python3 -O -m unittest discover -v -s tests", "python -B -O tests/test_x.py",
    { name: "terminal_exec", arguments: { command: "python", args: ["-O", "-m", "unittest", "discover"] } },
    { name: "python_session", arguments: { op: "start", command: "python -O -m unittest discover" } }
  ];
  const PLAIN: readonly Spec[] = ["python -m unittest discover", "python tests/test_x.py", "python -B -m unittest discover", "python -E -m pytest"];
  const OPTIMIZE_ENV: readonly Spec[] = [
    "PYTHONOPTIMIZE=1 python -m unittest discover", "PYTHONOPTIMIZE=2 python tests/test_x.py",
    { name: "shell", arguments: { command: "python -m unittest discover", env: { PYTHONOPTIMIZE: "1" } } },
    { name: "terminal_exec", arguments: { command: "python", args: ["-m", "unittest", "discover"], env: { PYTHONOPTIMIZE: "1" } } }
  ];
  it.each(rows(OPTIMIZED))("%s", (_title, spec) => { expect(ask(PYO, spec).qualifies).toBe(false); });
  it.each(rows(PLAIN))("%s", (_title, spec) => { expect(ask(PYO, spec).qualifies).toBe(true); });
  it.each(rows(OPTIMIZE_ENV))("%s", (_title, spec) => { expect(ask(PYO, spec).qualifies).toBe(false); });
});
