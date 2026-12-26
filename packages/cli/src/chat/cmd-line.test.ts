/** Which lines for cmd name a program that is not there. The lookup is the same on every system; that cmd takes the lines so is played on Windows below. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hasNoProgram } from "./cmd-line.js";
import { runWorkspaceLifecycleHooks } from "./lifecycle-hooks.js";

let root: string;
let env: Record<string, string>;
beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-cmd-line-")));
  for (const folder of ["here", "programs"]) mkdirSync(path.join(root, folder));
  writeFileSync(path.join(root, "here", "own.CMD"), "x");
  writeFileSync(path.join(root, "programs", "tool.EXE"), "x");
  writeFileSync(path.join(root, "programs", "with space.CMD"), "x");
  env = { PATH: path.join(root, "programs"), PATHEXT: ".EXE;.CMD" };
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
const missing = (line: string): boolean =>
  hasNoProgram(line, { cwd: path.join(root, "here"), env });

it.each([
  "tool",
  "tool --strict",
  "own",
  "tool.EXE x",
  '"with space" x',
  "@tool",
  "(tool & own)",
  "tool&&nowhere",
  "echo x",
  "echo.",
  "exit 1",
  "if exist a exit 1",
  "cd\\",
  "%TOOL% x",
  "",
  '"',
])("is there, or cannot be told: %j", (line) => expect(missing(line)).toBe(false));
it.each(["nowhere", "nowhere x", '"no where" x', "nowhere&&tool", "folder/nowhere x", "@nowhere"])(
  "is not there: %j",
  (line) => expect(missing(line)).toBe(true),
);

describe.runIf(process.platform === "win32")("a hook as a line, on Windows", () => {
  const run = (command: string) => {
    const workspaceRoot = path.join(root, "project");
    mkdirSync(path.join(workspaceRoot, ".omega"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, "no more.mjs"), "process.exit(2);");
    writeFileSync(path.join(workspaceRoot, "no more.cmd"), "@exit /b 2\r\n");
    writeFileSync(
      path.join(workspaceRoot, ".omega", "hooks.json"),
      JSON.stringify({ hooks: { PreToolUse: [{ command }] } }),
    );
    return runWorkspaceLifecycleHooks({
      workspaceRoot,
      event: "PreToolUse",
      toolName: "file_write",
      trusted: true,
    });
  };
  const node = `"${process.execPath}"`;
  it.each([
    `${node} "no more.mjs"`,
    `${node} -e "process.exit(2)"`,
    '"no more.cmd"',
    'powershell -NoProfile -Command "exit 2"',
    `echo x & ${node} -e "process.exit(2)"`,
    "exit 2",
  ])("refuses the step, with its quotes: %s", async (line) =>
    expect((await run(line)).blocked).toBe(true),
  );
  it("a program that is nowhere, and one that ends with 1", async () => {
    expect((await run("nowhere x")).outcomes[0]).toMatchObject({
      outcome: "error",
      exitCode: 9009,
    });
    expect((await run(`${node} -e "process.exit(1)"`)).outcomes[0]).toMatchObject({
      outcome: "error",
      exitCode: 1,
    });
  });
});
