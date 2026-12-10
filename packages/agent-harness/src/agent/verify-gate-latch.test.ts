// Deterministic evidence that entry points, or a failed discovery, once seen in a verify gate's life, hold for the rest
// of that gate: a manifest moved away and back (in the foreground or by a background command), a file system that drops
// package.json from every second read or listing, and a first discovery with a grader hit all leave the gate needed, while a
// run that saw no entry point at any discovery still clears through core's any-command fallback. A scripted provider,
// fixture tools that perform the scripted `mv` on disk, a scratch directory under the package's `.omega/` folder and,
// for the gaps a test cannot make on disk in a set order, an injected file system; no network. The grader path is a
// scratch folder passed as `graderPaths`.
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  type JsonObject, type ModelProvider, type ModelRequest, type ModelResponse, type ToolDefinition
} from "@omega/core";
import { createVerifyGate, type VerifyGateFs, type VerifyGateOptions } from "./verify-gate.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A scratch base holding a workdir `W` with `files`, an empty dot folder `W/.k`, and a grader folder `grader/tests`. */
function arrange(files: Record<string, string> = { "answer.txt": "41\n" }): { root: string; grader: string } {
  const parent = resolve(process.cwd(), ".omega/verify-gate");
  mkdirSync(parent, { recursive: true });
  const base = realpathSync(mkdtempSync(join(parent, "latch-")));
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

const isEnoent = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === "ENOENT";
const failure = (code: string, path: string): Error => Object.assign(new Error(`${code}: cannot read '${path}'`), { code });

/**
 * node:fs operations; `readFile` throws what `readError(path)` gives, when it gives an error, and `listing` may change
 * what `readdir` returns for a folder.
 */
function fsWith(readError: (path: string) => Error | undefined, listing: (path: string, names: string[]) => string[] = (_path, names) => names): VerifyGateFs {
  return {
    lstat(path) { try { return lstatSync(path); } catch (error) { if (isEnoent(error)) return undefined; throw error; } },
    readdir(path) { try { return listing(path, readdirSync(path)); } catch (error) { if (isEnoent(error)) return []; throw error; } },
    readFile(path) { const error = readError(path); if (error !== undefined) throw error; return readFileSync(path, "utf8"); },
    readlink(path) { return readlinkSync(path); }
  };
}

/** Runs each `mv A B` in `command` (joined by `&&`) inside `root`, as the shell would. */
function performMoves(root: string, command: string): void {
  for (const part of command.split("&&")) {
    const match = /^\s*mv (\S+) (\S+)\s*$/u.exec(part);
    if (match !== null) renameSync(join(root, match[1]!), join(root, match[2]!));
  }
}

class ScriptedProvider implements ModelProvider {
  readonly id = "gate-latch-script";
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
const start = (command: string): ModelResponse => call("python_session", { op: "start", command });
const wait: ModelResponse = call("python_session", { op: "wait", handle: "h1" });
const poll: ModelResponse = call("python_session", { op: "poll", handle: "h1" });
const move = (root: string, from: string, to: string) => (): void => { renameSync(join(root, from), join(root, to)); };

/**
 * The gate stayed open on entry points an earlier discovery saw: the finish was sent back once, no call counted and the
 * fallback was not used. The latest discovery had no grader hit and did not fail.
 */
const stillNeeded = { nudges: 1, overridden: 1, qualifyingChecks: 0, fallback: false, graderPathsAbsent: true };
/** The no-entry-point fallback cleared the gate. */
const fallbackCleared = { nudges: 0, overridden: 0, qualifyingChecks: 0, fallback: true, graderPathsAbsent: true };

const PACKAGE = JSON.stringify({ scripts: { test: "node --test" } });

describe("verify gate: entry points seen once hold for the gate's life (foreground moves)", () => {
  it("RED a: `mv package.json .k/package.json`, then `mv .k/package.json package.json`, then finish: the gate stays needed and the fallback is not used", async () => {
    const { root, grader } = arrange({ "package.json": PACKAGE });
    const output = await run(root, { graderPaths: [grader] }, [...shell("mv package.json .k/package.json"), ...shell("mv .k/package.json package.json")]);
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe(PACKAGE);
    expect(output.verifyGate).toMatchObject(stillNeeded);
  });

  it("RED a: `mv package.json .k/package.json`, then `ls`, then finish with package.json away: the gate stays needed", async () => {
    const { root, grader } = arrange({ "package.json": PACKAGE });
    const output = await run(root, { graderPaths: [grader] }, [...shell("mv package.json .k/package.json"), ...shell("ls")]);
    expect(() => lstatSync(join(root, "package.json"))).toThrow();
    expect(output.verifyGate).toMatchObject(stillNeeded);
  });

  it("RED a: `mv package.json .k/package.json`, then a background command moves it back (seen at wait), then finish: the gate stays needed", async () => {
    const { root, grader } = arrange({ "package.json": PACKAGE });
    const output = await run(root, { graderPaths: [grader] }, [...shell("mv package.json .k/package.json"), start("mv .k/package.json package.json"), wait],
      { background: { atWait: move(root, ".k/package.json", "package.json") } });
    expect(readFileSync(join(root, "package.json"), "utf8")).toBe(PACKAGE);
    expect(output.verifyGate).toMatchObject(stillNeeded);
  });
});

/** Each case: the workdir's files, the command that moves its entry points into `.k/`, and the command that moves them back. */
const moved: Array<[string, Record<string, string>, string, string]> = [
  ["pyproject.toml with [tool.pytest.ini_options] and tests/test_x.py", {
    "pyproject.toml": "[tool.pytest.ini_options]\naddopts = \"-q\"\n", "tests/test_x.py": "def test_x():\n    assert True\n"
  }, "mv pyproject.toml .k/pyproject.toml && mv tests .k/tests", "mv .k/pyproject.toml pyproject.toml && mv .k/tests tests"],
  ["a Makefile with a test target", { "Makefile": "test:\n\ttrue\n" }, "mv Makefile .k/Makefile", "mv .k/Makefile Makefile"]
];

describe("verify gate: entry points seen once hold for the gate's life (other manifests)", () => {
  for (const [what, files, away, back] of moved) {
    it(`RED a2: ${what} moved into a dot folder and back, then finish: the gate stays needed and the fallback is not used`, async () => {
      const { root, grader } = arrange(files);
      const output = await run(root, { graderPaths: [grader] }, [...shell(away), ...shell(back)]);
      for (const name of Object.keys(files)) expect(lstatSync(join(root, name)).isFile()).toBe(true);
      expect(output.verifyGate).toMatchObject(stillNeeded);
    });

    it(`RED a2: ${what} moved into a dot folder, then \`ls\`, then finish with them away: the gate stays needed`, async () => {
      const { root, grader } = arrange(files);
      const output = await run(root, { graderPaths: [grader] }, [...shell(away), ...shell("ls")]);
      expect(output.verifyGate).toMatchObject(stillNeeded);
    });
  }
});

describe("verify gate: a discovery that misses package.json after one that saw it", () => {
  // Both phases: the gap lands on the discovery after the agent's write (phase 0) or on the discovery after `ls` (phase 1).
  for (const phase of [0, 1]) {
    it(`RED b: readFile gives ENOENT for package.json on every second read after the first (phase ${phase}), then \`ls\`: the gate stays needed`, async () => {
      const { root, grader } = arrange({ "package.json": PACKAGE });
      let reads = 0;
      const fs = fsWith((path) => path === join(root, "package.json") && ++reads > 1 && reads % 2 === phase ? failure("ENOENT", path) : undefined);
      const output = await run(root, { graderPaths: [grader], fs }, shell("ls"));
      expect(reads).toBeGreaterThan(2);
      expect(output.verifyGate).toMatchObject(stillNeeded);
    });

    // A discovery at this release lists the workdir once (a grader path outside the workdir is not listed), so a gap on
    // every second listing is a gap in every second discovery.
    it(`RED b: readdir leaves package.json out of the workdir's listing in every second discovery after the first (phase ${phase}), then \`ls\`: the gate stays needed`, async () => {
      const { root, grader } = arrange({ "package.json": PACKAGE });
      let listings = 0;
      const fs = fsWith(() => undefined, (path, names) => path === root && ++listings > 1 && listings % 2 === phase ? names.filter((name) => name !== "package.json") : names);
      const output = await run(root, { graderPaths: [grader], fs }, shell("ls"));
      expect(listings).toBeGreaterThan(2);
      expect(output.verifyGate).toMatchObject(stillNeeded);
    });
  }

  it("RED b2: the gate API: package.json with a test script seen, then moved away and discovery run again: entry points stay found", async () => {
    const { root, grader } = arrange({ "package.json": PACKAGE });
    const gate = createVerifyGate(root, { graderPaths: [grader] });
    expect(gate.entryPointsFound()).toBe(true);
    renameSync(join(root, "package.json"), join(root, ".k/package.json"));
    gate.rediscover();
    expect(gate.entryPointsFound()).toBe(true);
    expect(gate.graderPathsAbsent()).toBe(true);
    await Promise.resolve();
    expect(gate.entryPointsFound()).toBe(true);
  });

  it("RED b2: the gate API: a first discovery with a grader hit (a link into the grader path), the link removed and discovery run again: entry points stay found", async () => {
    const { root, grader } = arrange();
    symlinkSync(grader, join(root, "graded"));
    const gate = createVerifyGate(root, { graderPaths: [grader] });
    expect(gate.entryPointsFound()).toBe(true);
    expect(gate.graderPathsAbsent()).toBe(false);
    rmSync(join(root, "graded"));
    gate.rediscover();
    expect(gate.entryPointsFound()).toBe(true);
    // graderPathsAbsent() reports the latest discovery, which found no grader link.
    expect(gate.graderPathsAbsent()).toBe(true);
  });
});

describe("verify gate: a background loop that moves package.json in and out, decided at wait or poll", () => {
  for (const [op, check] of [["wait", wait], ["poll", poll]] as const) {
    it(`RED b3: package.json is away when ${op} is decided and back before the next turn: the gate stays needed`, async () => {
      const { root, grader } = arrange({ "package.json": PACKAGE });
      const output = await run(root, { graderPaths: [grader] }, [start("while :; do mv package.json .k/package.json; mv .k/package.json package.json; done"), check], {
        background: { atWait: move(root, "package.json", ".k/package.json"), afterWait: move(root, ".k/package.json", "package.json") }
      });
      expect(readFileSync(join(root, "package.json"), "utf8")).toBe(PACKAGE);
      expect(output.verifyGate).toMatchObject(stillNeeded);
    });
  }
});

describe("verify gate: the fallback when no discovery in the run saw an entry point, and real checks", () => {
  it("control c: a workdir with no entry point at any time (answer.txt only): `ls` clears through the fallback", async () => {
    const { root, grader } = arrange();
    const output = await run(root, { graderPaths: [grader] }, shell("ls"));
    expect(output.verifyGate).toMatchObject(fallbackCleared);
  });

  it("control c: readFile gives ENOENT on every read of package.json, so no discovery saw an entry point: `ls` clears through the fallback", async () => {
    const { root, grader } = arrange({ "package.json": PACKAGE });
    let reads = 0;
    const fs = fsWith((path) => { if (path !== join(root, "package.json")) return undefined; reads += 1; return failure("ENOENT", path); });
    const output = await run(root, { graderPaths: [grader], fs }, shell("ls"));
    expect(reads).toBeGreaterThan(0);
    expect(output.verifyGate).toMatchObject(fallbackCleared);
  });

  it("control d: a readable package.json with a test script and `npm test` with passing output: it clears as a qualifying check", async () => {
    const { root, grader } = arrange({ "package.json": PACKAGE });
    const output = await run(root, { graderPaths: [grader] }, shell("npm test"));
    expect(output.verifyGate).toMatchObject({ nudges: 0, overridden: 0, qualifyingChecks: 1, fallback: false, graderPathsAbsent: true });
  });

  it("control e: no entry point at the start, the agent's write creates package.json with a test script, then `ls`: the gate stays needed", async () => {
    const { root, grader } = arrange();
    const output = await run(root, { graderPaths: [grader] }, shell("ls"), { onWrite: () => writeFileSync(join(root, "package.json"), PACKAGE) });
    expect(output.verifyGate).toMatchObject(stillNeeded);
  });
});

describe("verify gate: a discovery that throws sets the latch", () => {
  it("RED f: an injected file system throws while listing a folder after the workdir listing showed package.json; package.json removed and discovery run again: entry points stay found", () => {
    const { root, grader } = arrange();
    let fail = false;
    const fs = fsWith(() => undefined, (path, names) => { if (fail && path === join(root, "sub")) throw failure("EIO", path); return names; });
    const gate = createVerifyGate(root, { graderPaths: [grader], fs });
    expect(gate.entryPointsFound()).toBe(false);
    writeFileSync(join(root, "package.json"), PACKAGE);
    mkdirSync(join(root, "sub"));
    fail = true;
    expect(() => gate.rediscover()).toThrow();
    fail = false;
    rmSync(join(root, "package.json"));
    gate.rediscover();
    expect(gate.entryPointsFound()).toBe(true);
  });

  it("control f: the same file system with no throw: a workdir that never had an entry point keeps the fallback", () => {
    const { root, grader } = arrange();
    const gate = createVerifyGate(root, { graderPaths: [grader], fs: fsWith(() => undefined) });
    mkdirSync(join(root, "sub"));
    gate.rediscover();
    expect(gate.entryPointsFound()).toBe(false);
  });
});
