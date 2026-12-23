import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatTuiController, TuiStatus } from "./types.js";

vi.hoisted(() => {
  for (const name of ["TMUX", "STY", "ZELLIJ"]) delete process.env[name];
  process.env["TERM"] = "xterm-256color";
});

import { ChatApp } from "./App.js";
import { memoryComposerDraftStore } from "./composer-draft-store.js";
import { FORM_TEXT_DROPPED } from "./form-command.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { pasteMarkers } from "./paste-markers.js";
import { allSlashCommandEntries } from "./slash.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
beforeEach(() => {
  pasteMarkers.forget();
  pasteMarkers.request(); // the test output is no terminal, so the App does not ask
  pasteMarkers.read("\x1b[>0;276;0c"); // the terminal's name
});
afterEach(() => cleanup());

const STATUS = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;
const MARKS_PASTES = "\x1b[?2004;1$y";
const TYPED = "typed-too-early-5d1f";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function open() {
  await allSlashCommandEntries();
  const messages: string[] = [];
  const saved: string[] = [];
  const base = createMockTuiController({
    schedule: (fn) => {
      fn();
    },
  });
  const controller: ChatTuiController = Object.assign(Object.create(base) as ChatTuiController, {
    // The unsent text is kept under the saved record, so these tests see each text that would be kept.
    start: (handlers: Parameters<ChatTuiController["start"]>[0]) => {
      handlers.onSessionId?.("session", "rec-session");
      return base.start(handlers);
    },
    submit: (text: string) => {
      messages.push(text);
    },
    dispatchSlash: () => undefined,
    listSessions: async () => {
      await pause(20);
      return [];
    },
  });
  const store = memoryComposerDraftStore();
  const composerDraftStore = {
    ...store,
    save: (...args: Parameters<typeof store.save>) => {
      saved.push(args[1].text);
      store.save(...args);
    },
  };
  const view = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={110}
      composerDraftStore={composerDraftStore}
    />,
  );
  await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
  return { ...view, messages, saved };
}

const OPENING = [
  "/login",
  "/login openai",
  "/login --api-key",
  "/login openai --api-key",
  "/auth",
  "/model",
  "/provider add",
  "/provider add openai",
  "/provider rotate",
  "/secret DEMO_TOKEN",
  "/mcp key DEMO_TOKEN",
  "/mcp add demo npx demo",
  "/mcp tools demo",
  "/sessions",
  "/continue",
  "/manage",
  "/theme",
  "/skin",
  "/indicator",
  "/ps",
  "/credits",
  "/subscribe",
  "/migrate",
  "/tools",
  "/trust",
  "/onboard",
  "/setup",
  "/cd ..",
  "/connect github",
];
const WAYS: readonly (readonly [string, (command: string) => readonly string[]])[] = [
  ["in one read", (command) => [`${command}\r1\r${TYPED}\r`]],
  ["with no Enter at its end", (command) => [`${command}\r1\r${TYPED}`]],
  ["as a marked paste", (command) => [`${command}\r1\r\x1b[200~${TYPED}\x1b[201~\r`]],
  ["right behind the command", (command) => [`${command}\r${TYPED}\r`]],
  [
    "as a marked paste right behind the command",
    (command) => [`${command}\r\x1b[200~${TYPED}\x1b[201~\r`],
  ],
];

describe.each(OPENING)("%s and text that comes together with it", (command) => {
  it.each(WAYS)(
    "a terminal that marks pastes, %s: not sent, not shown, not saved",
    async (_name, reads) => {
      const { stdin, messages, saved, frames } = await open();
      stdin.write(MARKS_PASTES);
      for (const read of reads(command)) stdin.write(read);
      await pause(180);
      expect(messages).toEqual([]);
      expect(frames.join("\n")).not.toContain(TYPED);
      expect(saved.join("\n")).not.toContain(TYPED);
      await vi.waitFor(() =>
        expect(frames.join("\n").replace(/\s+/gu, " ")).toContain("Text that followed a command"),
      );
    },
  );

  it.each(WAYS)("any other terminal, %s: not sent, not shown, not saved", async (_name, reads) => {
    const { stdin, messages, saved, frames } = await open();
    for (const read of reads(command)) stdin.write(read);
    await pause(180);
    expect(messages).toEqual([]);
    expect(frames.join("\n")).not.toContain(TYPED);
    expect(saved.join("\n")).not.toContain(TYPED);
    await vi.waitFor(() =>
      expect(frames.join("\n").replace(/\s+/gu, " ")).toContain("Text that followed a command"),
    );
  });
});

describe("text that comes together with a command", () => {
  it.each(OPENING)(
    "%s: a form that is already open does not hand the rest of the text to the message box",
    async (command) => {
      // The other lists show it in their own search field.
      const shows = ["/sessions", "/continue", "/model"].includes(command);
      const { stdin, messages, saved, frames } = await open();
      stdin.write(MARKS_PASTES);
      for (const read of [`${command}\r`, TYPED.slice(0, 5), TYPED.slice(5, 9), TYPED.slice(9)]) {
        stdin.write(read);
        await pause(20);
      }
      await pause(300);
      expect(messages).toEqual([]);
      expect(saved.join("\n")).not.toContain(TYPED.slice(9));
      if (!shows) expect(frames.join("\n")).not.toContain(TYPED.slice(9));
    },
  );

  it.each([
    ["known", MARKS_PASTES],
    ["other", ""],
  ])(
    "%s terminal: a list that opens after a while gets none of the reads that follow at once",
    async (_name, answer) => {
      const { stdin, messages, frames } = await open();
      if (answer.length > 0) stdin.write(answer);
      for (const read of ["/sessions\r", "1\r", TYPED.slice(0, 9), `${TYPED.slice(9)}\r`]) {
        stdin.write(read);
        await pause(4);
      }
      await pause(180);
      expect(messages).toEqual([]);
      expect(frames.join("\n")).not.toContain(TYPED.slice(9));
    },
  );

  it.each([
    ["known", MARKS_PASTES],
    ["other", ""],
  ])(
    "%s terminal: the box gets none of it when the form closes in between",
    async (_name, answer) => {
      const { stdin, messages, saved, frames } = await open();
      if (answer.length > 0) stdin.write(answer);
      for (const read of ["/theme\r", "\r", TYPED.slice(0, 9), TYPED.slice(9), "\r"]) {
        stdin.write(read);
        await pause(25);
      }
      await pause(250);
      expect(messages).toEqual([]);
      expect(frames.join("\n") + saved.join("\n")).not.toContain(TYPED.slice(9));
      if (answer.length === 0) {
        stdin.write("\r"); // here the command waited for its own Enter
        await vi.waitFor(() => expect(frames.at(-1)).toContain("live preview"));
        await pause(150);
        stdin.write("\u001b");
        await pause(250);
      }
      stdin.write("a message");
      await pause(150);
      stdin.write("\r");
      await vi.waitFor(() => expect(messages).toEqual(["a message"]));
    },
  );

  it("other terminal: what is typed after the waiting command is not a part of it", async () => {
    const { stdin, messages, frames } = await open();
    stdin.write(`/login\r${TYPED}\r`);
    await pause(150);
    expect(frames.at(-1)).toContain("Enter runs the first line.");
    await pause(1_100);
    for (const key of "more") {
      stdin.write(key);
      await pause(5);
    }
    stdin.write("\r");
    await vi.waitFor(() => expect(frames.at(-1)).toContain("Sign in"));
    await pause(150);
    expect(messages).toEqual([]);
    expect(frames.join("\n").replace(/\s+/gu, " ")).not.toMatch(/\/login ?more/u);
  });

  it("a message before the command is sent", async () => {
    const { stdin, messages, frames } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write(`a message\r/theme\r${TYPED}\r`);
    await pause(250);
    expect(messages).toEqual(["a message"]);
    expect(frames.join("\n")).not.toContain(TYPED);
  });

  it("goes to the model when the command opened nothing", async () => {
    const { stdin, messages, frames } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/provider list\rfirst\rsecox\x7fnd\r");
    await vi.waitFor(() => expect(messages).toEqual(["first", "second"]));
    expect(frames.join("\n")).not.toContain(FORM_TEXT_DROPPED.slice(0, 40));
  });

  it("the box takes text again after a command that only answered", async () => {
    const { stdin, messages } = await open();
    stdin.write(MARKS_PASTES);
    stdin.write("/cd ..\rdropped\r");
    await pause(200);
    stdin.write("kept\r");
    await vi.waitFor(() => expect(messages).toEqual(["kept"]));
  });

  it("any other terminal: a pasted text that names such a command inside a sentence stays whole", async () => {
    const { stdin, lastFrame } = await open();
    stdin.write("run /login first\rthen go on\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("then go on"));
  });
});
