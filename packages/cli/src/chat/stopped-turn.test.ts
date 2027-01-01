import type { ToolResult } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQuietWatch, renderStoppedTurn, stoppedTurnSummary } from "./turn-output.js";
import type { ChatToolCallRecord } from "./types.js";

const call = (id: string, name: string, args: Record<string, string> = {}): ChatToolCallRecord => ({
  id,
  name,
  argumentKeys: Object.keys(args),
  arguments: args,
});
const result = (
  id: string,
  name: string,
  content: Record<string, unknown> = {},
  ok = true,
): ToolResult => ({ id, name, ok, content }) as ToolResult;

describe("the summary of a turn that was stopped", () => {
  it("names the changed files, the last commands with their end, what was open and the last words", () => {
    const calls = [
      call("1", "file_write", { path: "a.ts" }),
      call("2", "edit_file", { path: "b.ts" }),
      call("3", "edit_file", { path: "a.ts" }),
      call("4", "file_move", { path: "c.ts", to: "d.ts" }),
      call("5", "edit_file", { path: "no.ts" }),
      call("6", "shell", { command: "ls" }),
      call("7", "shell", { command: "npm test" }),
      call("8", "shell", { command: "npm run build" }),
      call("9", "shell", { command: "rm x" }),
      call("10", "shell", { command: "npm run e2e" }),
    ];
    const results = [
      result("1", "file_write"),
      result("2", "edit_file"),
      result("3", "edit_file"),
      result("4", "file_move"),
      result("5", "edit_file", {}, false),
      result("6", "shell", { exitCode: 0 }),
      result("7", "shell", { exitCode: 1 }),
      result("8", "shell", { exitCode: 137, timedOut: true }),
      result("9", "shell", {}, false),
    ];
    expect(stoppedTurnSummary(calls, results, ["I look first.", "Now the tests.", " "])).toEqual({
      filesChanged: ["b.ts", "a.ts", "d.ts"],
      lastCommands: [
        { command: "npm test", exitCode: 1 },
        { command: "npm run build", outcome: "timed out" },
        { command: "rm x", outcome: "not run" },
      ],
      unfinished: ["shell"],
      lastText: "Now the tests.",
    });
  });

  it("says so when nothing was done, and stays short when much was", () => {
    expect(stoppedTurnSummary([], [], [])).toEqual({ filesChanged: [], lastCommands: [] });
    const many = Array.from({ length: 25 }, (_, n) => String(n));
    const summary = stoppedTurnSummary(
      many.map((n) => call(n, "file_write", { path: n })),
      many.map((n) => result(n, "file_write")),
      ["w".repeat(5_000)],
    );
    expect(summary.filesChanged).toHaveLength(20);
    expect(summary.moreFiles).toBe(5);
    expect(summary.lastText!.length).toBeLessThan(700);
  });

  it("goes to stderr for a script, without control characters, and not to a person's chat", () => {
    const out: string[] = [],
      err: string[] = [];
    const io = {
      stdout: { write: (text: string) => out.push(text) > 0 },
      stderr: { write: (text: string) => err.push(text) > 0 },
    };
    const summary = stoppedTurnSummary(
      [call("1", "shell", { command: "npm test" })],
      [result("1", "shell", { exitCode: 1 })],
      ["red \u001b[2J"],
    );
    renderStoppedTurn({ ...io, isTty: true } as never, summary);
    expect(err).toEqual([]);
    renderStoppedTurn({ ...io, isTty: false, oneShot: true } as never, summary);
    expect(out).toEqual([]);
    expect(err.join("")).toContain(
      "Files changed: none\n  Last commands: npm test (exit 1)\n  Last words of the model: red",
    );
    expect(err.join("")).not.toContain("\u001b");
  });
});

describe("a turn in which nothing runs", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const event = (kind: string, callId = "") => ({ kind, data: { callId } });

  it("says after a minute that it goes on, and then every two", () => {
    const said: string[] = [];
    const watch = createQuietWatch((line) => said.push(line));
    watch.trace(event("model.requested"));
    vi.advanceTimersByTime(600_000);
    expect(said).toEqual([]); // the wait for a model has its own line
    watch.trace(event("model.responded"));
    vi.advanceTimersByTime(64_000);
    expect(said).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(said).toEqual([
      "Still working on this turn: no model call and no tool has run for 1 min.\n",
    ]);
    vi.advanceTimersByTime(240_000);
    expect(said).toHaveLength(3);
    expect(said[2]).toContain("for 5 min");
    watch.stop();
    vi.advanceTimersByTime(600_000);
    expect(said).toHaveLength(3);
  });

  it("is quiet while one of several tools runs", () => {
    const said: string[] = [];
    const watch = createQuietWatch((line) => said.push(line));
    watch.trace(event("tool.started", "a"));
    watch.trace(event("tool.started", "b"));
    watch.trace(event("tool.finished", "a"));
    vi.advanceTimersByTime(300_000);
    expect(said).toEqual([]);
    watch.trace(event("tool.finished", "b"));
    vi.advanceTimersByTime(65_000);
    expect(said).toHaveLength(1);
    watch.stop();
  });
});
