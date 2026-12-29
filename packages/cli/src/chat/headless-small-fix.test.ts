/** A small fix whose test has passed is done: the run given as an argument ends at its answer. A test that did not pass, or did not run, is still asked for. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolCall, ToolResult, VerifyGatePolicy } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatHeadlessVerifyGateOption } from "./headless-verify-gate.js";

let root: string;
const save = (name: string, text: string): void => writeFileSync(path.join(root, name), text);
const scripts = (test: string): void =>
  save("package.json", JSON.stringify({ name: "app", scripts: { test } }));
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-small-fix-"));
  scripts("node test.js");
  save("test.js", "require('assert').equal(1, 1);\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const gate = (): VerifyGatePolicy =>
  chatHeadlessVerifyGateOption({ oneShot: true, setting: "on", workspaceRoot: root }).verifyGate!;
/** Whether this command, with this end, is the test that the change waits for. */
function counts(
  command: string,
  end: { exitCode?: number; stdout?: string; stderr?: string; timedOut?: boolean } = {},
  policy = gate(),
  args: object = {},
): boolean {
  const call = { id: "t", name: "shell", arguments: { command, ...args } } as ToolCall;
  const content = { exitCode: 0, stdout: "", stderr: "", ...end };
  const result: ToolResult = { id: "t", name: "shell", ok: content.exitCode === 0, content };
  return policy.invokesEntryPoint(call) && policy.testsRan!(call, result);
}

describe("a test run that ended with exit code 0 counts", () => {
  it.each([
    ["npm test", ""],
    ["npm test", "> app@1.0.0 test\n> node test.js\n\n"],
    ["npm run test", "ok\n"],
    ["npm test 2>&1", "all good\n"],
    ["node test.js", ""],
    ["node cart.test.js", "3 checks\n"],
    ["node --test", "# tests 2\n# pass 2\n# fail 0\n"],
    ["npm test", "0 failed, 4 passed\n"],
  ])("%s, which printed %j", (command, stdout) => {
    expect(counts(command, { stdout })).toBe(true);
  });
});

describe("what does not count", () => {
  it.each<[string, Parameters<typeof counts>[1]]>([
    ["npm test", { exitCode: 1 }],
    ["npm test", { timedOut: true }],
    ["npm test", { stdout: "No tests found\n" }],
    ["npm test", { stdout: "0 tests\n" }],
    ["npm test", { stdout: "Tests: 0 passed\n" }],
    ["npm test", { stdout: "1 failed, 4 passed\n" }],
    ["npm test", { stderr: "\u001b[31mFAIL\u001b[0m cart.test.js\n" }],
    ["npm test", { stdout: "not ok 1 - total\n" }],
    // The end of these lines is not the end of the tests.
    ["npm test || true", {}],
    ["npm test | tail -5", {}],
    ["npm test; echo done", {}],
    // These run no test.
    ["node --version", {}],
    ['node -e "process.exit(0)"', {}],
    ["npm test --help", {}],
    ["echo npm test", {}],
    ["cat test.js", {}],
  ])("%s with %j", (command, end) => {
    expect(counts(command, end)).toBe(false);
  });

  it("a test that was started in the background", () => {
    expect(counts("npm test", {}, gate(), { background: true })).toBe(false);
  });

  it("a test command that this run rewrote", () => {
    const policy = gate();
    scripts("true");
    expect(counts("npm test", {}, policy)).toBe(false);
  });
});
