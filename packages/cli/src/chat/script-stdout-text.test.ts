/**
 * What scripts read from `omega chat` when stdout is not a terminal: the text 1.9.0 printed there, byte for byte. A chat at
 * a terminal may say more, or say it better.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { renderFailedTurnOutput } from "./turn-output.js";
import type { ChatCommandIo } from "./types.js";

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

/** Runs the chat on the offline echo model in a new folder that holds one text file. */
async function chat(terminal: boolean, args: readonly string[], lines?: readonly string[]) {
  const workspace = mkdtempSync(path.join(tmpdir(), "script-stdout-"));
  folders.push(workspace);
  writeFileSync(path.join(workspace, "notes.txt"), "fixture");
  const { text, io } = streams(terminal);
  const code = await chatCommand(["--backend", "echo", "--no-tui", "--no-onboarding", ...args], {
    ...io,
    isTty: terminal,
    workspace,
    env: { HOME: workspace, OMEGA_HOME: path.join(workspace, ".home"), PATH: process.env.PATH },
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    ...(lines === undefined
      ? {}
      : {
          stdin: (async function* () {
            yield* lines;
          })(),
        }),
  } as never);
  return { code, ...text };
}

describe("a failed turn", () => {
  const RESUME = "omega chat --session chat-1 --model m1";
  const fail = (terminal: boolean, message: string, answerCut: boolean, oneShot = true) => {
    const { text, io } = streams(terminal);
    renderFailedTurnOutput({
      io: { ...io, color: false, oneShot } as ChatCommandIo,
      json: false,
      turn: 1,
      line: "do the task",
      message,
      ...(answerCut ? { answerCut } : {}),
      ...(oneShot ? { oneShot: { model: "m1", sessionId: "chat-1", resume: RESUME } } : {}),
    } as never);
    return text;
  };
  const again = "Fix the cause above, then run this command again.";
  const CUT =
    "Model provider m1 stream interrupted after 1 event(s) (168 bytes) (chat.completions).";
  // The message, the fix 1.9.0 printed for it, and what a later version knows better.
  for (const [name, message, fix, better] of [
    ["an answer cut on every try", CUT, again, `run \`${RESUME} "continue"\``],
    [
      "a prompt that is too long",
      "400 prompt is too long",
      again,
      "is longer than the model can read",
    ],
    [
      "a model the account cannot use",
      "400 The 'm1' model is not supported when using this account",
      again,
      "not available on this account",
    ],
    [
      "such a model behind a 503",
      "503 The 'm1' model is not supported when using this account",
      "the model backend is rate-limiting or overloaded. Wait a minute, then run this command again.",
      "not available on this account",
    ],
    ["an empty balance", "400 Insufficient balance", again, "out of credit"],
  ] as const) {
    it(`-p, ${name}: 1.9.0's block on stdout, the better words on stderr`, () => {
      const { stdout, stderr } = fail(false, message, message === CUT);
      expect(stdout).toBe(
        [
          "",
          `  ✗ The message failed: ${message}`,
          `  Fix: ${fix}`,
          `  The message is saved in session chat-1. After the fix, \`${RESUME}\` reopens it.`,
          "",
        ].join("\n"),
      );
      expect(stderr).toContain(better);
    });

    it(`-p at a terminal, ${name}: the better words on screen, nothing on stderr`, () => {
      const { stdout, stderr } = fail(true, message, message === CUT);
      expect(stdout).toContain(better);
      expect(stderr).toBe("");
    });
  }

  it("-p, a cause that 1.9.0 named as well: nothing on stderr", () => {
    const { stdout, stderr } = fail(false, "429 slow down", false);
    expect(stdout).toContain("is rate-limiting or overloaded");
    expect(stderr).toBe("");
  });

  for (const [name, message, better] of [
    ["an answer cut", CUT, "The connection dropped before the answer was complete."],
    ["a chat that is too long", "400 prompt is too long", "Type /compact to shorten a long chat"],
    ["a refused key", "401 invalid api key", "/login shows how to sign in again."],
  ] as const) {
    it(`a piped chat, ${name}: 1.9.0's lines on stdout, the better words on stderr`, () => {
      const { stdout, stderr } = fail(false, message, message === CUT, false);
      expect(stdout).toMatch(
        /^\n {2}Turn failed\.\n {2}Use \/retry --json to preview the last request\.\n {2}Details withheld\.\n {2}State: .+\n$/u,
      );
      expect(stderr).toContain(better);
    });
  }
});

describe("the welcome text in a folder of documents", () => {
  it("a piped chat and its /home print what 1.9.0 printed", async () => {
    const { stdout: out } = await chat(false, [], ["/home\n", "/exit\n"]);
    expect(out.split("What do you want to build?")).toHaveLength(3);
    expect(out.split("▸ type a task…    build · fix · explain · refactor")).toHaveLength(3);
    expect(out).not.toContain("What do you want done?");
  });

  it("a chat at a terminal names what the folder holds", async () => {
    const { stdout: out } = await chat(true, [], ["/exit\n"]);
    expect(out).toContain("What do you want done?");
    expect(out).not.toContain("What do you want to build?");
  });
});

describe("--continue with nothing saved", () => {
  const NOTICE = "no saved sessions in this project yet — starting a new session.\n";
  for (const [name, args, lines] of [
    ["-p before --continue", ["-p", "do it", "--continue"], undefined],
    ["a piped message", ["--continue"], ["do it\n"]],
  ] as const) {
    it(`${name}: the notice is the first line of stdout, and the message is answered`, async () => {
      const { code, stdout, stderr } = await chat(false, args, lines);
      expect(code).toBe(0);
      expect(stdout.startsWith(NOTICE)).toBe(true);
      expect(stdout).toContain("Echo: do it");
      expect(stderr).not.toContain("no saved sessions");
    });
  }
});
