import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveSwitchedModel } from "./model-switch-save.js";
import type { ChatCommandIo } from "./types.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function* lines(): AsyncIterable<string> {}

describe("saveSwitchedModel", () => {
  const cases: readonly [string, ChatCommandIo, boolean][] = [
    ["a terminal", { stdinIsTty: true, isTty: true }, true],
    ["a terminal, with the output in a file", { stdinIsTty: true, isTty: false }, false],
    ["a pipe", { stdinIsTty: false }, false],
    ["a pipe, with the output on a terminal", { stdinIsTty: false, isTty: true }, false],
    ["a prompt argument at a terminal", { stdinIsTty: true, isTty: true, oneShot: true }, false],
    ["an injected input under a declared terminal", { stdin: lines(), isTty: true }, true],
    ["an injected input that says nothing", { stdin: lines() }, false],
  ];
  it.each(cases)("input from %s", (_name, io, saved) => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-model-save-"));
    roots.push(root);
    const file = path.join(root, ".omega", "chat.config.json");
    expect(saveSwitchedModel(io, root, "openai", "gpt-4o-mini")).toEqual(
      saved ? { savedForProject: true } : {},
    );
    expect(existsSync(file)).toBe(saved);
    if (saved)
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
        backend: "openai",
        model: "gpt-4o-mini",
      });
  });
});
