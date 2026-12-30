/**
 * Line mode: `/undo` in a session restored from disk (`--session` at startup, or `/resume` mid-session)
 * says edits made before the resume are not tracked, and stops saying so once `/new` leaves that session.
 * Driven through the real line-mode loop with one shared in-memory session store across processes.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelStreamEvent,
} from "@omega/core";
import { chatCommand } from "../chat-command.js";

const RESUMED =
  "Nothing to undo: edits made before this session was resumed are not tracked by /undo. Git can bring them back.";
const FRESH =
  "Nothing to undo: no change of Omega's file tools is left. What a shell command changed, /rewind --files or git can bring back.";

class ReplyProvider implements ModelProvider {
  readonly id = "fixture-capture";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "ok" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line;
}

let root: string;
let workspace: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-undo-resume-"));
  workspace = path.join(root, "ws");
  mkdirSync(workspace, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function run(
  args: readonly string[],
  store: InMemoryDurableRunStore,
  lines: readonly string[],
): Promise<string> {
  const buffer: string[] = [];
  await chatCommand(["--model", "fixture-capture", ...args], {
    stdout: { write: (value: string) => (buffer.push(value), true) },
    isTty: false,
    env: {
      HOME: path.join(root, "home"),
      OMEGA_HOME: path.join(root, "omega-home"),
      OMEGA_BRAIN_DIR: path.join(root, "brain"),
    } as NodeJS.ProcessEnv,
    provider: new ReplyProvider(),
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: store,
    stdin: scriptedLines([...lines, "/exit"]),
  });
  return buffer.join("");
}

/** The `Nothing to undo …` lines in print order. */
function undoLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("Nothing to undo"));
}

describe("line-mode /undo after a resume", () => {
  it("names untracked earlier edits after --session, and not after /new", async () => {
    const store = new InMemoryDurableRunStore();
    expect(undoLines(await run(["--session", "undo-resume-a"], store, ["/undo", "q1"]))).toEqual([
      FRESH,
    ]);
    const resumed = await run(["--session", "undo-resume-a"], store, ["/undo", "/new", "/undo"]);
    expect(undoLines(resumed)).toEqual([RESUMED, FRESH]);
  }, 60_000);

  it("names untracked earlier edits after a mid-session /resume", async () => {
    const store = new InMemoryDurableRunStore();
    await run(["--session", "undo-resume-b"], store, ["q1"]);
    const switched = await run(["--session", "undo-resume-c"], store, [
      "/undo",
      "/resume undo-resume-b",
      "/undo",
    ]);
    expect(undoLines(switched)).toEqual([FRESH, RESUMED]);
  }, 60_000);
});
