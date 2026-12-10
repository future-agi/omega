/**
 * The scheduler modules sit on the `omega --help` path (the schedule daemon is imported by the personal service), so
 * they import nothing from the chat command or the full-screen TUI (startup-module-graph.process.test.ts keeps those
 * out of `--help`). The quit words a fired prompt is refused for match the chat command's own set.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CHAT_COMMAND_QUIT_COMMANDS } from "../chat-command/commands.js";
import { scheduledPromptRefusal } from "./scheduler.js";

const SRC = path.resolve(import.meta.dirname, "..");
const importsOf = (file: string): string[] =>
  [...readFileSync(path.join(SRC, file), "utf8").matchAll(/^import[^;]*?from\s+"([^"]+)"/gmu)].map((match) => match[1]!);

describe("scheduler modules on the --help path", () => {
  it.each(["chat/scheduler.ts", "chat/scheduler-store.ts", "schedule-daemon.ts"])("%s imports no chat-command or TUI module", (file) => {
    expect(importsOf(file).filter((specifier) => /chat-command|\/tui\//u.test(specifier))).toEqual([]);
  });

  it("every chat quit word is refused as a scheduled prompt", () => {
    expect([...CHAT_COMMAND_QUIT_COMMANDS].filter((word) => scheduledPromptRefusal(word) === undefined)).toEqual([]);
  });
});
