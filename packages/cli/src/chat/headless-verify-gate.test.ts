import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { JsonObject, Message, ToolCall } from "@omega/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  REMINDER,
  answerWithFirstSummary,
  chatHeadlessVerifyGateOption,
} from "./headless-verify-gate.js";

const PASSED = " Test Files  1 passed (1)\n      Tests  3 passed (3)\n";

describe("the checks of a repository that count for the verify gate", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-gate-scripts-"));
    const manifest = (folder: string, value: JsonObject) => {
      mkdirSync(path.join(root, folder), { recursive: true });
      writeFileSync(path.join(root, folder, "package.json"), JSON.stringify(value));
    };
    manifest(".", {
      name: "omega",
      scripts: { "check:late-imports": "node check.mjs", deploy: "x" },
    });
    manifest("packages/cli", {
      name: "@omega/cli",
      scripts: { test: "vitest run", "check:own": "x" },
    });
    manifest("packages/docs", { name: "@omega/docs", scripts: {} });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** Whether the line clears the gate when it ends with `exitCode` and prints `stdout`. */
  function counts(command: string, stdout = "", exitCode = 0, cwd?: string): boolean {
    const gate = chatHeadlessVerifyGateOption({ oneShot: true, setting: "on", workspaceRoot: root })
      .verifyGate!;
    const call: ToolCall = {
      id: "1",
      name: "shell",
      arguments: { command, ...(cwd !== undefined ? { cwd } : {}) },
    };
    const content = { exitCode, stdout, stderr: "" };
    return (
      gate.invokesEntryPoint(call) &&
      gate.testsRan?.(call, { id: "1", name: "shell", ok: exitCode === 0, content }) === true
    );
  }

  it.each([
    "pnpm check:late-imports",
    "pnpm run check:late-imports",
    "npm run check:late-imports",
    "pnpm --filter omega check:late-imports",
  ])("takes %s when it passes, and not when it fails", (command) => {
    expect(counts(command)).toBe(true);
    expect(counts(command, "", 1)).toBe(false);
  });

  it("looks for the script in the folder where the line runs", () => {
    expect(counts("pnpm check:own", "", 0, "packages/cli")).toBe(true);
    expect(counts("pnpm check:own")).toBe(false);
    expect(counts("pnpm check:late-imports", "", 0, "packages/cli")).toBe(false);
    expect(counts("pnpm check:late-imports", "", 0, "..")).toBe(false);
  });

  it.each([
    "pnpm --filter @omega/cli test",
    "pnpm --filter=@omega/cli test",
    "pnpm -F @omega/cli run test",
    "pnpm --filter ./packages/cli test",
  ])("takes %s when its output shows that tests ran", (command) => {
    expect(counts(command, PASSED)).toBe(true);
    expect(counts(command, "")).toBe(false);
    expect(counts(command, PASSED, 1)).toBe(false);
  });

  it.each([
    "pnpm check:unknown",
    "pnpm deploy",
    "pnpm check:late-imports || true",
    "pnpm check:late-imports | tail -1",
    "pnpm check:late-imports; true",
    "pnpm check:late-imports --help",
    "pnpm --filter @omega/docs test",
    "pnpm --filter nobody test",
    "pnpm --filter ../other test",
    "echo pnpm check:late-imports",
  ])("does not take %s", (command) => {
    expect(counts(command, PASSED)).toBe(false);
  });
  it("refuses headless verification in an untrusted directory when required", () => {
    expect(() => chatHeadlessVerifyGateOption({ oneShot: true, setting: "on", workspaceRoot: root, requireTrustedDirectory: true, env: { OMEGA_HOME: path.join(root, "omega-home") } })).toThrow(/verification is refused/u);
  });
});

describe("the answer of a run that the gate sent back", () => {
  const said = (content: string): Message => ({ role: "assistant", content });
  const reminder: Message = {
    role: "user",
    content: REMINDER,
    metadata: { runtimeContinuation: "verify_before_finish" },
  };
  const summary = "I changed the parser. It is not finished: the CSV path is missing.";
  const recap = "After the last change, I ran: pnpm test. 3 passed.";

  it("is the first summary with the result of the tests behind it", () => {
    const messages = [
      { role: "user", content: "fix it" } as Message,
      said(summary),
      reminder,
      said(""),
      said(recap),
    ];
    expect(answerWithFirstSummary(recap, messages)).toBe(`${summary}\n\n${recap}`);
  });

  it("does not say a thing twice", () => {
    expect(answerWithFirstSummary("Done.", [said("Done."), reminder, said("Done.")])).toBe("Done.");
    const whole = `${summary} All tests pass.`;
    expect(answerWithFirstSummary(whole, [said(summary), reminder, said(whole)])).toBe(whole);
  });

  it("stays as it is without a reminder, or when it is not what the model said last", () => {
    expect(answerWithFirstSummary(recap, [said(summary), said(recap)])).toBe(recap);
    const typed: Message = { role: "user", content: REMINDER };
    expect(answerWithFirstSummary(recap, [said(summary), typed, said(recap)])).toBe(recap);
    expect(answerWithFirstSummary("[withheld]", [said(summary), reminder, said(recap)])).toBe(
      "[withheld]",
    );
  });
});
