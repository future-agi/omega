/** A hook that is written as one line, on Windows: cmd gets it as it stands in the file, also with quotes in it. */
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runWorkspaceLifecycleHooks } from "./lifecycle-hooks.js";

/** What the hooks were started with. Null: they really start. */
const starts = vi.hoisted(() => ({ seen: null as unknown[][] | null }));
vi.mock("../own-programs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../own-programs.js")>();
  const spawnForProject = (...given: unknown[]): unknown => {
    if (starts.seen === null)
      return (actual.spawnForProject as (...all: unknown[]) => unknown)(...given);
    starts.seen.push(given);
    const child = Object.assign(new EventEmitter(), {
      pid: undefined,
      kill: () => true,
      stdin: Object.assign(new EventEmitter(), { write: () => true, end: () => {} }),
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    setImmediate(() => child.emit("close", 2));
    return child;
  };
  return { ...actual, spawnForProject };
});

let workspaceRoot: string;
beforeEach(() => {
  workspaceRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "omega hook line ")));
  mkdirSync(path.join(workspaceRoot, ".omega"));
});
afterEach(() => {
  starts.seen = null;
  vi.restoreAllMocks();
  rmSync(workspaceRoot, { recursive: true, force: true });
});
const beforeStep = (hook: Record<string, unknown>) => {
  writeFileSync(
    path.join(workspaceRoot, ".omega", "hooks.json"),
    JSON.stringify({ hooks: { PreToolUse: [hook] } }),
  );
  return runWorkspaceLifecycleHooks({
    workspaceRoot,
    event: "PreToolUse",
    toolName: "file_write",
    trusted: true,
  });
};

describe("what cmd is started with", () => {
  beforeEach(() => {
    starts.seen = [];
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  });

  it.each([
    "exit 2",
    'node "C:\\my tools\\no.mjs" "a b"',
    'check || echo "b"',
    "echo a^&b %PATH%",
    "C:\\tools\\",
  ])("the line as it is written, in quotes that cmd takes off: %s", async (line) => {
    await beforeStep({ command: line });
    const [file, words, options] = starts.seen?.[0] ?? [];
    expect(file).toMatch(/cmd\.exe$/iu);
    expect(words).toEqual(["/d", "/s", "/c", `"${line}"`]);
    expect(options).toMatchObject({ windowsVerbatimArguments: true });
  });

  it.each([
    [{ command: ["node", "-e", 'say("x")'] }, ["-e", 'say("x")']],
    [{ command: "node", args: ["a b"] }, ["a b"]],
  ])("a list is started as before: %j", async (hook, words) => {
    await beforeStep(hook);
    const [file, given, options] = starts.seen?.[0] ?? [];
    expect([file, given]).toEqual(["node", words]);
    expect(options).not.toHaveProperty("windowsVerbatimArguments");
  });
});

describe.runIf(process.platform === "win32")("on Windows", () => {
  const node = `"${process.execPath}"`;
  it.each([
    "exit 2",
    `${node} "no more.mjs"`,
    `${node} -e "process.exit(2)"`,
    '"no more.cmd"',
    'powershell -NoProfile -Command "exit 2"',
    `echo x & ${node} -e "process.exit(2)"`,
  ])("the hook refuses the step: %s", async (line) => {
    writeFileSync(path.join(workspaceRoot, "no more.mjs"), "process.exit(2);");
    writeFileSync(path.join(workspaceRoot, "no more.cmd"), "@exit /b 2\r\n");
    expect((await beforeStep({ command: line })).blocked).toBe(true);
  });

  it.each([
    ["exit 0", undefined],
    ["exit 1", 1],
    [`${node} -e "process.exit(1)"`, 1],
    [`${node} -e "" || echo "b"`, undefined],
  ])("the hook lets it go on: %s", async (line, exitCode) => {
    const { blocked, outcomes } = await beforeStep({ command: line });
    expect(blocked).toBe(false);
    expect(outcomes[0]).toMatchObject(
      exitCode === undefined ? { outcome: "allowed" } : { outcome: "error", exitCode },
    );
  });
});
