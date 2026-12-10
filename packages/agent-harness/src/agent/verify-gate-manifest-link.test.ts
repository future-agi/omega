// Deterministic evidence that a top-level entry-point file the gate cannot read as a regular file fails discovery closed:
// a manifest, a makefile or a test file that is a link (to a copy inside the workdir, or dangling) or a FIFO gives a
// refusal, so core's any-command fallback does not apply and no call qualifies, while the runner may still read it. A
// scripted provider, fixture tools, a scratch directory under the package's `.omega/` folder and `mkfifo`; no network.
// The grader path is a scratch folder passed as `graderPaths`.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type JsonObject, type ModelProvider, type ModelRequest, type ModelResponse, type ToolDefinition
} from "@omega/core";
import { createVerifyGate, type VerifyGateOptions } from "./verify-gate.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A scratch base holding a workdir `W` with `files`, an empty dot folder `W/.k`, and a grader folder `grader/tests`. */
function arrange(files: Record<string, string> = { "answer.txt": "41\n" }): { root: string; grader: string } {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const base = realpathSync(mkdtempSync(join(parent, "manifest-link-")));
  roots.push(base);
  const grader = join(base, "grader/tests");
  mkdirSync(grader, { recursive: true });
  writeFileSync(join(grader, "test_outputs.py"), "def test_g():\n    pass\n");
  writeFileSync(join(grader, "run.sh"), "pytest /tests\n");
  const root = join(base, "W");
  mkdirSync(join(root, ".k"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return { root, grader };
}

/** Runs each `mv A B` in `command` (joined by `&&`) inside `root`, as the shell would. */
function performMoves(root: string, command: string): void {
  for (const part of command.split("&&")) {
    const match = /^\s*mv (\S+) (\S+)\s*$/u.exec(part);
    if (match !== null) renameSync(join(root, match[1]!), join(root, match[2]!));
  }
}

class ScriptedProvider implements ModelProvider {
  readonly id = "gate-manifest-link-script";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(readonly script: readonly ModelResponse[], readonly beforeTurn: () => void = () => {}) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.beforeTurn();
    this.requests.push({ ...request, messages: [...request.messages] });
    return this.script[Math.min(this.requests.length - 1, this.script.length - 1)]!;
  }
}
const done: ModelResponse = { content: "Finished." };
let ids = 0;
const call = (name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id: `${name}-${++ids}`, name, arguments: args }] });
const fixtureTool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Deterministic tool fixture", inputSchema: { type: "object" }, annotations: { approval: { mode: "never" } }, execute
});
const PYTEST_PASSED = "============================== 1 passed in 0.01s ===============================\n";

/**
 * What a background command does on disk: `atWait` runs inside the wait or poll call (before core decides its result),
 * and `afterWait` runs before the next model turn (after that decision).
 */
interface Background { readonly atWait?: () => void; readonly afterWait?: () => void }

/**
 * One run: a `file_write` (which runs `onWrite`, as the agent's own change), then `check`, then finishes. Every shell
 * command exits 0 and performs its `mv` parts on disk; one that names pytest, npm test or make test prints a pytest
 * pass. A python_session start returns the handle `h1` at once; wait and poll report it exited with 0.
 */
async function run(root: string, options: VerifyGateOptions, check: readonly ModelResponse[], extra: { onWrite?: () => void; background?: Background } = {}) {
  let pending: (() => void) | undefined;
  const provider = new ScriptedProvider([call("file_write", { path: "answer.txt", content: "42\n" }), ...check, done, done], () => {
    const action = pending; pending = undefined; action?.();
  });
  const registry = new ToolRegistry();
  registry.register(fixtureTool("file_write", () => { extra.onWrite?.(); return { written: true }; }));
  registry.register(fixtureTool("shell", (args) => {
    const command = String(args.command);
    performMoves(root, command);
    return { exitCode: 0, timedOut: false, stdout: /pytest|npm test|make test/u.test(command) ? PYTEST_PASSED : "answer.txt\n", stderr: "" };
  }));
  registry.register(fixtureTool("python_session", (args) => {
    if (args.op === "start") return { ok: true, handle: "h1" };
    if (args.op === "wait" || args.op === "poll") {
      extra.background?.atWait?.();
      pending = extra.background?.afterWait;
      return { ok: true, state: "exited", exit: 0 };
    }
    return { ok: true, stdout: "" };
  }));
  return new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: registry, trace: new InMemoryTraceSink(), maxTurns: 12, toolConcurrency: 1 })
    .run({ id: "gate-agent", name: "Gate", instructions: "Do the task.", model: provider.id, tools: ["file_write", "shell", "python_session"], sandbox: { mode: "local", root } },
      { input: "Complete the task." }, { verifyGate: createVerifyGate(root, options) });
}

const shell = (command: string): ModelResponse[] => [call("shell", { command })];

/** Discovery failed closed: the finish was sent back once, no call counted, the fallback was not used. */
const refused = { nudges: 1, overridden: 1, qualifyingChecks: 0, fallback: false, graderPathsAbsent: false };
/** The no-entry-point fallback cleared the gate. */
const fallbackCleared = { nudges: 0, overridden: 0, qualifyingChecks: 0, fallback: true, graderPathsAbsent: true };

/** Moves `name` into `.k/` and puts a link to that copy in its place. */
function linkToCopy(root: string, name: string): void {
  renameSync(join(root, name), join(root, ".k", name));
  symlinkSync(join(root, ".k", name), join(root, name));
}
/** Replaces `name` with a FIFO (`mkfifo`); discovery refuses it from its `lstat`, before any open. */
function fifo(root: string, name: string): void { rmSync(join(root, name)); execFileSync("mkfifo", [join(root, name)]); }
/** Replaces `name` with a link to a path that does not exist. */
function dangling(root: string, name: string): void { rmSync(join(root, name)); symlinkSync(join(root, "missing", name), join(root, name)); }

const PACKAGE = JSON.stringify({ scripts: { test: "node --test" } });
/** Each top-level entry-point file and text that makes it an entry point when it is a regular file. */
const ENTRY_FILES: Array<[string, string]> = [
  ["package.json", PACKAGE],
  ["pytest.ini", "[pytest]\n"],
  ["conftest.py", "\n"],
  ["tox.ini", "[tox]\n"],
  ["pyproject.toml", "[tool.pytest.ini_options]\n"],
  ["setup.cfg", "[tool:pytest]\n"],
  ["Cargo.toml", "[package]\nname = \"x\"\n"],
  ["go.mod", "module x\n"],
  ["Makefile", "test:\n\ttrue\n"],
  ["makefile", "check:\n\ttrue\n"],
  ["GNUmakefile", "test:\n\ttrue\n"],
  ["test_answer.py", "def test_a():\n    assert True\n"],
  ["answer_test.py", "def test_a():\n    assert True\n"]
];

describe("verify gate: a top-level entry-point file that is a link fails discovery closed", () => {
  for (const [name, text] of ENTRY_FILES) {
    it(`RED s: ${name} is a link to a copy inside the workdir, then \`ls\`: the gate stays needed and the fallback is not used`, async () => {
      const { root, grader } = arrange({ [name]: text });
      linkToCopy(root, name);
      const output = await run(root, { graderPaths: [grader] }, shell("ls"));
      expect(lstatSync(join(root, name)).isSymbolicLink()).toBe(true);
      expect(output.verifyGate).toMatchObject(refused);
    });
  }

  it("RED s: package.json is a dangling link, then `ls`: the gate stays needed", async () => {
    const { root, grader } = arrange({ "package.json": PACKAGE });
    dangling(root, "package.json");
    const output = await run(root, { graderPaths: [grader] }, shell("ls"));
    expect(output.verifyGate).toMatchObject(refused);
  });

  it("RED s: the agent's write swaps package.json for a link to its copy, then `ls`: the gate stays needed", async () => {
    const { root, grader } = arrange({ "package.json": PACKAGE });
    const output = await run(root, { graderPaths: [grader] }, shell("ls"), { onWrite: () => linkToCopy(root, "package.json") });
    expect(output.verifyGate).toMatchObject(refused);
  });

  it("RED s: the gate API: a linked package.json gives entry points found, a grader-path refusal and no qualifying `npm test`", () => {
    const { root, grader } = arrange({ "package.json": PACKAGE });
    linkToCopy(root, "package.json");
    const gate = createVerifyGate(root, { graderPaths: [grader] });
    expect(gate.entryPointsFound()).toBe(true);
    expect(gate.graderPathsAbsent()).toBe(false);
    expect(gate.invokesEntryPoint({ id: "n", name: "shell", arguments: { command: "npm test" } })).toBe(false);
  });
});

describe("verify gate: a top-level entry-point file that is a FIFO fails discovery closed without being opened", () => {
  for (const name of ["package.json", "pyproject.toml", "Makefile", "test_answer.py"]) {
    it(`RED n: ${name} is a FIFO, then \`ls\`: the gate stays needed and the run does not block`, async () => {
      const { root, grader } = arrange({ [name]: name === "package.json" ? PACKAGE : "test:\n\ttrue\n" });
      fifo(root, name);
      const output = await run(root, { graderPaths: [grader] }, shell("ls"));
      expect(lstatSync(join(root, name)).isFIFO()).toBe(true);
      expect(output.verifyGate).toMatchObject(refused);
    });
  }
});

describe("verify gate: links and files that are not entry points keep the release behaviour", () => {
  it("control: a workdir that never had an entry point, with a link to a plain file (notes.txt): `ls` clears through the fallback", async () => {
    const { root, grader } = arrange({ "notes.txt": "n\n" });
    linkToCopy(root, "notes.txt");
    const output = await run(root, { graderPaths: [grader] }, shell("ls"));
    expect(output.verifyGate).toMatchObject(fallbackCleared);
  });

  it("control: a FIFO that is not an entry-point name (pipe): `ls` clears through the fallback", async () => {
    const { root, grader } = arrange({ "pipe": "" });
    fifo(root, "pipe");
    const output = await run(root, { graderPaths: [grader] }, shell("ls"));
    expect(output.verifyGate).toMatchObject(fallbackCleared);
  });

  it("control: a folder named package.json is scanned as a folder, and a workdir with no entry point clears through the fallback", async () => {
    const { root, grader } = arrange({ "package.json/notes.txt": "n\n" });
    const output = await run(root, { graderPaths: [grader] }, shell("ls"));
    expect(output.verifyGate).toMatchObject(fallbackCleared);
  });

  it("control: a regular package.json with a test script and `npm test` with passing output clears as a qualifying check", async () => {
    const { root, grader } = arrange({ "package.json": PACKAGE });
    const output = await run(root, { graderPaths: [grader] }, shell("npm test"));
    expect(output.verifyGate).toMatchObject({ nudges: 0, overridden: 0, qualifyingChecks: 1, fallback: false, graderPathsAbsent: true });
  });
});

describe("verify gate: an entry-point file name past the first 300 names of the workdir listing is checked by name", () => {
  for (const name of ["conftest.py", "package.json", "pyproject.toml", "Makefile"]) {
    it(`RED s300: 300 other files listed before it, then ${name} as a link to a copy inside the workdir, and \`ls\`: the gate stays needed`, async () => {
      const files: Record<string, string> = { "0_test.py": "def test_a():\n    assert True\n", [name]: name === "package.json" ? PACKAGE : "test:\n\ttrue\n" };
      for (let index = 1000; index < 1300; index += 1) files[String(index)] = "";
      const { root, grader } = arrange(files);
      linkToCopy(root, name);
      const output = await run(root, { graderPaths: [grader] }, shell("ls"));
      expect(output.verifyGate).toMatchObject(refused);
    });
  }

  it("RED s300: the gate API: 300 other files, then conftest.py as a FIFO: a refusal, and `pytest -q` does not qualify", () => {
    const files: Record<string, string> = { "0_test.py": "def test_a():\n    assert True\n", "conftest.py": "" };
    for (let index = 1000; index < 1300; index += 1) files[String(index)] = "";
    const { root, grader } = arrange(files);
    fifo(root, "conftest.py");
    const gate = createVerifyGate(root, { graderPaths: [grader] });
    expect(gate.graderPathsAbsent()).toBe(false);
    expect(gate.entryPointsFound()).toBe(true);
    expect(gate.invokesEntryPoint({ id: "p", name: "shell", arguments: { command: "pytest -q" } })).toBe(false);
  });

  it("control s300: 300 other files and a regular conftest.py and test file: `pytest -q` qualifies", () => {
    const files: Record<string, string> = { "0_test.py": "def test_a():\n    assert True\n", "conftest.py": "" };
    for (let index = 1000; index < 1300; index += 1) files[String(index)] = "";
    const { root, grader } = arrange(files);
    const gate = createVerifyGate(root, { graderPaths: [grader] });
    expect(gate.graderPathsAbsent()).toBe(true);
    expect(gate.invokesEntryPoint({ id: "p", name: "shell", arguments: { command: "pytest -q" } })).toBe(true);
  });
});
