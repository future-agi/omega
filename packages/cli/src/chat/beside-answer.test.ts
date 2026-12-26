import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { renderSuccessfulTurnOutput } from "./turn-output.js";
import type { ChatCommandIo } from "./types.js";
import { extractChangedFilesFromToolResults } from "./verify-tree.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function streams(terminal: boolean) {
  const text = { stdout: "", stderr: "" };
  const io = {
    stdout: { isTTY: terminal, write: (chunk: string) => ((text.stdout += chunk), true) },
    stderr: { write: (chunk: string) => ((text.stderr += chunk), true) },
  };
  return { text, io };
}

/** One settled turn that wrote a file, missed another, ran out of rounds and ran no command after its edit. */
function render(
  io: Partial<ChatCommandIo>,
  terminal: boolean,
  notes: boolean,
  more: object = {},
): void {
  renderSuccessfulTurnOutput({
    io: { ...io, color: false } as ChatCommandIo,
    json: false,
    isTty: terminal,
    turnRich: false,
    turnLiveStream: false,
    streamed: "",
    turn: 1,
    line: "fix it",
    events: [],
    run: {
      id: "run-1",
      agentId: "agent",
      content: "Done.",
      messages: [],
      traceId: "trace-1",
      toolCalls: [],
      learningItems: [],
      memoriesWritten: [],
      toolResults: notes
        ? [{ id: "c1", name: "edit_file", ok: true, content: { path: "a.ts" } }]
        : [],
      ...(notes ? { stopReason: "turn_limit" } : {}),
    } as never,
    content: "Done.",
    ...(notes
      ? {
          completionFileCheck: {
            protocol: "omega-chat-completion-file-check/v1" as const,
            written: ["/w/a.ts"],
            missing: ["/w/b.ts"],
            unchecked: [],
            notice:
              "Files written and checked: /w/a.ts\nFile check failed (missing or empty): /w/b.ts",
          },
        }
      : {}),
    toolCalls: notes ? [{ id: "c1", name: "edit_file", arguments: { path: "a.ts" } }] : [],
    attempt: 1,
    sessionCost: { priced: false, usd: 0 },
    ...more,
  } as never);
}

const NOTES = ["Files written and checked: /w/a.ts", "File check failed", "--max-turns allows"];

it("a last answer that is the refused one above it is not printed again, and any other one is", () => {
  const printed = (more: object): string => {
    const { text, io } = streams(true);
    render(io, true, false, more);
    return text.stdout;
  };
  for (const turnRich of [true, false]) {
    const same = printed({ turnRich, refusedAnswer: "Done.\n" });
    expect(same).toContain("Omega stays with this answer.");
    expect(same).not.toContain("Done.");
    expect(printed({ turnRich, refusedAnswer: "Done!" })).toContain("Done.");
    expect(printed({ turnRich })).not.toContain("Omega stays");
  }
  // A record for a program holds the whole answer.
  expect(JSON.parse(printed({ json: true, refusedAnswer: "Done." }))).toMatchObject({
    content: "Done.",
  });
});

describe("lines about a turn that are not its answer", () => {
  for (const [name, terminal, oneShot] of [
    ["-p into a pipe", false, true],
    ["-p at a terminal", true, true],
    ["a piped chat", false, false],
  ] as const) {
    it(`${name}: go to stderr, and stdout is the same as for a turn without them`, () => {
      const plain = streams(terminal);
      render({ ...plain.io, oneShot }, terminal, false);
      const noted = streams(terminal);
      render({ ...noted.io, oneShot }, terminal, true);
      expect(noted.text.stdout).toBe(plain.text.stdout);
      for (const note of NOTES) expect(noted.text.stderr).toContain(note);
      expect(noted.text.stderr.includes("Commands run after the last file edit: none")).toBe(
        oneShot,
      );
    });
  }

  it("a chat at a terminal: only what needs the person stays on screen", () => {
    const { text, io } = streams(true);
    render(io, true, true);
    for (const note of NOTES.slice(1)) expect(text.stdout).toContain(note);
    expect(text.stdout).not.toContain("Files written and checked");
    expect(text.stderr).toBe("");
  });

  it("a piped message with hidden characters: what was removed is told on stderr", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "beside-answer-"));
    folders.push(workspace);
    const provider = {
      id: "fixture",
      supports: ["text"],
      generate: async () => ({ content: "a plain answer", toolCalls: [] }),
    } as unknown as ModelProvider;
    const run = async (message: string) => {
      const { text, io } = streams(false);
      await chatCommand(["--model", "fixture", "--session", "beside"], {
        ...io,
        isTty: false,
        provider,
        workspace,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        stdin: (async function* () {
          yield message;
        })(),
      } as never);
      return text;
    };
    const plain = await run("say it");
    const hidden = await run("say\u0007 it\u0085");
    expect(plain.stdout).toContain("a plain answer");
    const shown = (text: string): string =>
      text.replace(/[\u0007\u0085]/gu, "").replace(/beside-answer-\w+/gu, "P");
    expect(shown(hidden.stdout)).toBe(shown(plain.stdout));
    expect(hidden.stderr).toMatch(/removed/iu);
  });

  it("a refused write is not named among the written files", () => {
    const write = (path: string, ok: boolean) => ({
      id: path,
      name: "file_write",
      ok: true,
      content: ok ? { path } : { path, ok: false, error: "Not written: too short" },
    });
    expect(
      extractChangedFilesFromToolResults([write("a.ts", true), write("big.txt", false)], "/w"),
    ).toEqual(["a.ts"]);
  });
});
