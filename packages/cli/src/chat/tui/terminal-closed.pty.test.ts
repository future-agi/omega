/**
 * How the chat ends when its terminal is closed or it gets a signal, in a real pseudo-terminal. The test closes the
 * terminal as closing a window does: the chat gets its hang-up signal and every later write to the terminal fails.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  exitWith,
  savedSessions,
  startChatMachine,
  type ChatMachine,
} from "./chat-pty.test-helper.js";

const QUESTION = "count the harbour lights";
const CUT_OFF = "[cut off: the chat closed before this turn finished]";
const TRUSTED = ["--no-onboarding", "--trust-directory", "trusted"];

let machine: ChatMachine;
beforeAll(async () => {
  machine = await startChatMachine();
});
afterAll(() => machine.close());

function expectSavedTurn(work: string): void {
  const saved = savedSessions(work);
  expect(saved).toContain(QUESTION);
  expect(saved).toContain("Lamp 0.");
  expect(saved).toContain(CUT_OFF);
}

describe.skipIf(process.platform === "win32")("closing the terminal while a turn runs", () => {
  it.each([
    { when: "while the reply streams", flags: [], message: QUESTION, command: false },
    {
      when: "in full screen while the reply streams",
      flags: ["--fullscreen"],
      message: QUESTION,
      command: false,
    },
    {
      when: "during a shell command",
      flags: ["--yolo"],
      message: `${QUESTION} with a command`,
      command: true,
    },
  ])(
    "$when saves the question and the reply so far",
    async ({ flags, message, command }) => {
      const chat = machine.start({ flags: [...TRUSTED, ...flags] });
      try {
        await chat.until(() => chat.output().includes("type a task"), "the message box", 240_000);
        // The chat may still be starting. What is typed now, once, has to reach the model all the same.
        await chat.send(message);
        await chat.until(
          () =>
            command
              ? existsSync(path.join(chat.work, "started"))
              : chat.output().includes("Lamp 2."),
          command ? "the shell command" : "a part of the reply",
          60_000,
        );
        chat.bridge.kill("SIGHUP"); // the bridge closes the terminal
        expect(await chat.exited).toBe(exitWith(129));
        expectSavedTurn(chat.work);
      } finally {
        await chat.end();
      }
    },
    360_000,
  );

  it("fails a one-shot turn that was cut off, when no hang-up signal reaches it", async () => {
    const chat = machine.start({
      flags: ["--no-tui", ...TRUSTED, "-p", QUESTION],
      noHangUp: true,
    });
    try {
      // Line mode prints a paragraph once it is whole; until then its progress line is what writes to the terminal.
      await chat.until(() => chat.output().includes(" generating "), "the reply", 240_000);
      chat.bridge.kill("SIGHUP");
      expect(await chat.exited).toBe(exitWith(129));
    } finally {
      await chat.end();
    }
  }, 360_000);

  it.each([{ name: "doctor" }, { name: "providers list" }])(
    "fails `omega $name`, whose result nobody got, when no hang-up signal reaches it",
    async ({ name }) => {
      const run = machine.start({ flags: [], command: name.split(" "), noHangUp: true });
      try {
        await run.until(() => run.output().includes("ready"), "its start");
        run.bridge.kill("SIGHUP"); // before it prints its result: it has set its exit code by the time that fails
        expect(await run.exited).toBe(exitWith(129));
      } finally {
        await run.end();
      }
    },
    360_000,
  );
});

describe.skipIf(process.platform === "win32")("SIGTERM while a turn runs", () => {
  it("saves the turn and exits with 143, in a chat that painted before it loaded", async () => {
    const chat = machine.start({ flags: ["--no-onboarding"], fast: true });
    try {
      await chat.answerTrustCard();
      await chat.send(QUESTION);
      await chat.until(() => chat.output().includes("Lamp 2."), "a part of the reply");
      chat.signal("SIGTERM");
      expect(await chat.exited).toBe(exitWith(143));
      expectSavedTurn(chat.work);
    } finally {
      await chat.end();
    }
  }, 360_000);
});
