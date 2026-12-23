import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  asksForSecret,
  createFormInputHold,
  cutAfterFormCommand,
  formOpening,
} from "./form-command.js";

const CHAT = fileURLToPath(new URL("..", import.meta.url));

describe("commands that can open a form", () => {
  it.each([
    ["/login", "opens"],
    ["/login openai", "opens"],
    ["/signin", "opens"],
    ["/model", "opens"],
    ["/model opus", "may-open"],
    ["/provider add", "may-open"],
    ["/secret GITHUB_TOKEN", "opens"],
    ["/mcp key GITHUB_TOKEN", "opens"],
    ["/theme", "opens"],
    ["/theme nebula", undefined],
    ["/trust", "opens"],
    ["/trust reset", undefined],
    ["/logout", "opens"],
    ["/focus on", undefined],
    ["/setup wizard", "opens"],
    ["/cd ../other", "opens"],
    ["/connect", undefined],
    ["/connect github", "opens"],
    ["/help", undefined],
    ["/status", undefined],
    ["/compact", undefined],
    ["login", undefined],
    ["!login", undefined],
    ["", undefined],
  ])("%s: %s", (line, opening) => {
    expect(formOpening(line)).toBe(opening);
  });

  it.each([
    ["/login openai", true],
    ["/setup", true],
    ["/connect github", true],
    ["/provider add", true],
    ["/secret DEMO_TOKEN", true],
    ["/mcp key DEMO_TOKEN", true],
    ["/theme", false],
    ["/sessions", false],
    ["/cd ..", false],
    ["/help", false],
    ["my /login fails", false],
  ])("%s can ask for a secret: %s", (line, secret) => {
    expect(asksForSecret(line)).toBe(secret);
  });

  // A backend command that starts to ask belongs in askingBackendCommand.
  it("knows every place where a backend command asks for a line", () => {
    const asking = readdirSync(CHAT)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter((name) => /await withControlPrompt\(/u.test(readFileSync(join(CHAT, name), "utf8")));
    expect(asking).toEqual([
      "approval-gate.ts", // approval cards in the full-screen chat
      "cd-surface.ts", // /cd
      "directory-trust-line-command.ts", // line mode only; the full-screen chat has its own card
      "setup-surface.ts", // /setup
      "slash-command-composition.ts", // line mode only
    ]);
  });
});

describe("cutAfterFormCommand", () => {
  const opens = (line: string): boolean => line === "/login";
  it.each([
    ["", "/login\n1\nkey", "/login"],
    ["", "hello\n/login\n1", "hello\n/login"],
    ["/log", "in\n1", "in"],
    ["/login", "\n", ""],
    ["", "/login", undefined],
    ["", "see /login\nthen go on", undefined],
  ])("%j + %j", (before, text, part) => {
    expect(cutAfterFormCommand(before, text, opens)).toBe(part);
  });
});

describe("createFormInputHold", () => {
  it("keeps the input in order, and says whether it had text", () => {
    const hold = createFormInputHold();
    expect(hold.active()).toBe(false);
    hold.start("may-open");
    const seen: string[] = [];
    hold.add(() => seen.push("a"), "a");
    hold.add(() => seen.push("Enter"), "");
    expect([hold.active(), hold.opening()]).toEqual([true, "may-open"]);
    const { again, hadText } = hold.end();
    for (const run of again) run();
    expect([seen, hadText, hold.active()]).toEqual([["a", "Enter"], true, false]);
    hold.start("opens");
    hold.add(() => undefined, "");
    expect(hold.end().hadText).toBe(false);
  });
});
