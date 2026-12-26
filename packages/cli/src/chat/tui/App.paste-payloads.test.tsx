import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { memoryComposerDraftStore } from "./composer-draft-store.js";
import { INPUT_HISTORY_CAP, tuiInputHistoryFilePath } from "./input-history-store.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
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
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ESC = "\x1b";
const CTRL_R = "\x12";
const CTRL_U = "\x15";
const CTRL_Y = "\x19";
const UNDO = "\x1b[122;6u";
const TOKEN = "[pasted 30 lines — sent in full]";
const WORDS = "why does this fail: ";
const log = (name: string): string =>
  Array.from({ length: 30 }, (_, i) => `${name} line ${i}`).join("\n");
const [A, B, C] = [log("alpha"), log("beta"), log("gamma")];
const pause = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

async function open(props: Partial<Parameters<typeof ChatApp>[0]> = {}) {
  const sent: string[] = [];
  let handlers: TuiEventHandlers | undefined;
  const controller: ChatTuiController = {
    start(next) {
      handlers = next;
      next.onSessionId?.("session", "rec-session");
      next.onStatus({ statusLabel: "ready", busy: false });
    },
    submit(text) {
      sent.push(text);
    },
    interrupt() {},
    resolveApproval() {},
    stop() {},
    currentSessionId: () => "session",
  };
  const view = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={110} {...props} />,
  );
  await vi.waitFor(() => expect(view.lastFrame() ?? "").toMatch(/type a task|sent in full/u));
  const box = (): string =>
    /│ ›(.*)│/u
      .exec(
        (view.lastFrame() ?? "")
          .split("\n")
          .filter((line) => line.includes("│ ›"))
          .at(-1) ?? "",
      )?.[1]
      ?.replace("▍", "")
      .trim() ?? "";
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await pause();
    }
  };
  const paste = (text: string): Promise<void> => press(`\x1b[200~${text}\x1b[201~`);
  const send = async (words: string, text: string): Promise<void> => {
    await press(words);
    await paste(text);
    expect(box()).toBe(`${words}${TOKEN}`);
    await press("\r");
  };
  return {
    ...view,
    sent,
    box,
    press,
    paste,
    send,
    status: (busy: boolean) =>
      handlers?.onStatus(
        busy ? { busy, statusLabel: "working" } : { busy, statusLabel: "ready", settledTurn: true },
      ),
  };
}

describe("a line sends the pastes that were put into it", () => {
  it("two lines that read the same send their own pastes, and each comes back with its own", async () => {
    const chat = await open();
    await chat.send(WORDS, A);
    await chat.send(WORDS, B);
    expect(chat.sent).toEqual([WORDS + A, WORDS + B]);
    await chat.press(UP, UP);
    expect(chat.box()).toBe(WORDS + TOKEN);
    await chat.press("\r");
    expect(chat.sent.at(-1)).toBe(WORDS + A);
    await chat.press(UP, UP, UP, DOWN, "\r"); // now alpha, beta, alpha: up to the first, down to the second
    expect(chat.sent.at(-1)).toBe(WORDS + B);
    await chat.press(CTRL_R, "why", CTRL_R, "\r", "\r"); // the match before the newest
    expect(chat.sent.at(-1)).toBe(WORDS + A);
    await chat.press(ESC, ESC, "\r");
    expect(chat.sent.at(-1)).toBe(WORDS + A);
  });

  it("a full history drops its oldest line, and every paste stays with its own line", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-full-history-"));
    try {
      const env = { OMEGA_HOME: path.join(home, "omega-home") } as NodeJS.ProcessEnv;
      mkdirSync(env.OMEGA_HOME!, { recursive: true });
      const earlier = Array.from({ length: INPUT_HISTORY_CAP }, (_, n) => `earlier ${n}`);
      earlier[0] = "the zebra line";
      writeFileSync(
        tuiInputHistoryFilePath(env),
        earlier.map((text) => `${JSON.stringify({ text })}\n`).join(""),
      );
      const chat = await open({ workspaceRoot: home, env });
      await chat.press(CTRL_R, "zebra", "\r");
      expect(chat.box()).toBe("the zebra line"); // there while nothing newer needs its place
      await chat.press(CTRL_U);
      await chat.send(WORDS, A);
      await chat.send(WORDS, B);
      await chat.press(UP, UP, "\r");
      expect(chat.sent.at(-1)).toBe(WORDS + A);
      await chat.press(CTRL_R, "zebra");
      expect(chat.lastFrame()).not.toContain("the zebra line");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("a trip through history brings the unsent line back with its own paste", async () => {
    const chat = await open();
    await chat.send(WORDS, A);
    await chat.press(WORDS);
    await chat.paste(B);
    await chat.press(UP, DOWN, "\r");
    expect(chat.sent.at(-1)).toBe(WORDS + B);
  });

  it("a recalled line can be edited and take a new paste of the same size", async () => {
    const chat = await open();
    await chat.send(WORDS, A);
    await chat.press(UP, " and ");
    await chat.paste(B);
    expect(chat.box()).toBe(`${WORDS}${TOKEN} and [pasted 30 lines #2 — sent in full]`);
    await chat.press("\r");
    expect(chat.sent.at(-1)).toBe(`${WORDS}${A} and ${B}`);
    await chat.press(UP, UP, CTRL_U, WORDS);
    await chat.paste(C);
    await chat.press("\r");
    expect(chat.sent.at(-1)).toBe(WORDS + C);
  });

  it("two pastes of one size in a line both arrive", async () => {
    const chat = await open();
    await chat.paste(A);
    await chat.press(" or ");
    await chat.paste(B);
    await chat.press("\r");
    expect(chat.sent).toEqual([`${A} or ${B}`]);
  });

  it("undo and a cut that is put back keep the paste they had", async () => {
    const chat = await open();
    await chat.paste(A);
    await chat.press(CTRL_U);
    await chat.paste(B);
    await chat.press(" then ", CTRL_Y);
    expect(chat.box()).toBe(`${TOKEN} then [pasted 30 lines #2 — sent in full]`);
    await chat.press("\r");
    expect(chat.sent.at(-1)).toBe(`${B} then ${A}`);
    await chat.paste(A);
    await chat.press(CTRL_U);
    await chat.paste(B);
    await chat.press(UNDO, UNDO);
    expect(chat.box()).toBe(TOKEN);
    await chat.press("\r");
    expect(chat.sent.at(-1)).toBe(A);
  });

  it("lines that wait while a turn runs keep their own pastes", async () => {
    const chat = await open();
    await chat.send(WORDS, A);
    chat.status(true);
    await pause();
    await chat.send(WORDS, B);
    await chat.send(WORDS, C);
    for (const count of [2, 3]) {
      chat.status(false);
      await vi.waitFor(() => expect(chat.sent).toHaveLength(count));
      chat.status(true);
      await pause();
    }
    expect(chat.sent).toEqual([WORDS + A, WORDS + B, WORDS + C]);
  });

  it("a saved draft sends the paste that was saved with it", async () => {
    const saved = {
      text: WORDS + TOKEN,
      pastes: [
        { placeholder: TOKEN, payload: A },
        { placeholder: TOKEN, payload: B },
      ],
    };
    const chat = await open({
      composerDraftStore: memoryComposerDraftStore(new Map([["rec-session", saved]])),
    });
    await pause(900);
    await chat.press("\r");
    expect(chat.sent).toEqual([WORDS + B]);
  });
});
