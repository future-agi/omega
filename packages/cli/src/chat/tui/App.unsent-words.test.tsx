/** What was typed and not sent when the chat ends stands in the message box at the next start in the same folder. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { bindLiveChatSession } from "../session-switch.js";
import { withShortKeys } from "../typed-keys.js";
import { memoryComposerDraftStore } from "./composer-draft-store.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { messageBoxText } from "./message-box.test-helper.js";
import { createTuiTurnQueue } from "./turn-queue.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";
import {
  forgetUnsentWords,
  knowKeys,
  leaveUnsentWords,
  takeUnsentWords,
  wasCleared,
  wordsAreIn,
} from "./unsent-words.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
const STATUS = {
  model: "sim",
  sandbox: true,
  busy: false,
  statusLabel: "ready",
} as TuiStatus;

let root: string;
let folder: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-app-unsent-"));
  folder = path.join(root, "shop");
  mkdirSync(folder);
  env = { ...process.env, HOME: root, OMEGA_HOME: path.join(root, ".omega") };
  forgetUnsentWords();
  knowKeys(withShortKeys);
});
afterEach(() => {
  cleanup();
  forgetUnsentWords();
  rmSync(root, { recursive: true, force: true });
});

/** The chat of a person at a terminal, in `folder`. */
async function open(
  more: Partial<Parameters<typeof ChatApp>[0]> = {},
  held: string[] = [],
  begins: (next: TuiEventHandlers) => void = () => undefined,
) {
  let handlers: TuiEventHandlers | undefined;
  const sent: string[] = [];
  const turnQueue = createTuiTurnQueue();
  const controller = {
    turnQueue,
    start(next: TuiEventHandlers) {
      handlers = next;
      begins(next);
      next.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit: (text: string) => void sent.push(text),
    interrupt() {},
    resolveApproval() {},
    dispatchSlash: async () => undefined,
    messagesHeld: () => held,
  } as unknown as ChatTuiController;
  const view = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={110}
      fromTerminal
      workspaceRoot={folder}
      env={env}
      {...more}
    />,
  );
  const frame = (): string => view.lastFrame() ?? "";
  await vi.waitFor(() => expect(frame()).toMatch(/^ *You |❯ /mu));
  await vi.waitFor(() => expect(handlers).toBeDefined()); // the session begins a turn after the first picture
  const press = async (...keys: readonly string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
  };
  return { frame, press, sent, turnQueue, box: () => messageBoxText(frame()), on: () => handlers! };
}

const keepForNextStart = (...texts: string[]): void => {
  wordsAreIn(() => ({ folder, texts }));
  leaveUnsentWords(env);
};

describe("the next start in the folder", () => {
  it("has the words in the box, and sends them only when the person does", async () => {
    keepForNextStart("fix the login page");
    const chat = await open();
    await vi.waitFor(() => expect(chat.box()).toContain("fix the login page"));
    expect(chat.frame()).toContain("Not sent yet. Enter sends");
    // An Enter that was meant for the shell, and is held down.
    await chat.press("\r\r", ...Array.from({ length: 12 }, () => "\r"));
    expect(chat.sent).toEqual([]);
    expect(chat.frame()).toContain("Not sent yet. Wait two");
    expect(chat.box()).toContain("fix the login page");
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    await chat.press("\r");
    expect(chat.sent).toEqual(["fix the login page"]);
    expect(takeUnsentWords(folder, env)).toBeUndefined();
  });

  it("does not send them by an Enter that was meant for another question", async () => {
    keepForNextStart("fix the login page");
    const chat = await open(
      { onboarding: true, autoOpenLoginMenu: true, detectReusableLogins: () => [] },
      [],
      (next) =>
        next.onModelOptions([
          {
            vendor: "anthropic",
            label: "Anthropic",
            defaultModel: "claude-opus-5-6",
            configured: false,
            via: "none",
          },
        ]),
    );
    await vi.waitFor(() => expect(chat.frame()).toContain("Connect a model"));
    expect(chat.frame()).not.toContain("Enter sends it");
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    await chat.press("\r", "\r", "\r", "\r");
    expect(chat.frame()).not.toContain("Your message goes out after this");
    expect(chat.sent).toEqual([]);
  });

  it("leaves them where they are while something newer stands in the box", async () => {
    keepForNextStart("fix the login page");
    const chat = await open({ initialDraft: "write the footer" });
    expect(chat.box()).toContain("write the footer");
    expect(chat.box()).not.toContain("login");
    expect(takeUnsentWords(folder, env)).toBe("fix the login page");
  });
});

describe("a chat that opens with an unsent line of its own", () => {
  it("keeps that line behind the up arrow when the box has the words of the folder", async () => {
    keepForNextStart("fix the login page");
    const drafts = memoryComposerDraftStore(
      new Map([["chat-1", { text: "the cart is empty", pastes: [] }]]),
    );
    const chat = await open({ composerDraftStore: drafts });
    await vi.waitFor(() => expect(chat.box()).toContain("fix the login page"));
    chat.on().onSessionId!("chat-1");
    await vi.waitFor(() =>
      expect(chat.frame()).toContain("Your unsent line from before is kept: ↑ brings it back."),
    );
    expect(chat.box()).toContain("fix the login page");
    expect(drafts.load("chat-1")?.text).toBe("fix the login page");
    await chat.press("\u001b[A");
    expect(chat.box()).toContain("the cart is empty");
  });

  it("says nothing about a line that is the same", async () => {
    const drafts = memoryComposerDraftStore(
      new Map([["chat-1", { text: "the cart is empty", pastes: [] }]]),
    );
    const chat = await open({ composerDraftStore: drafts, initialDraft: "the cart is empty" });
    chat.on().onSessionId!("chat-1");
    await chat.press();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(chat.frame()).not.toContain("Your unsent line from before");
  });
});

describe("the end of a chat without a turn", () => {
  it("keeps what waits, what waits for a model, and what stands in the box, in this order", async () => {
    const chat = await open({}, ["fix the login page"]);
    chat.turnQueue.add("and then the cart", "and then the cart");
    chat.turnQueue.add("/model", undefined, { run: "slash" });
    await chat.press("the footer too");
    const said = leaveUnsentWords(env);
    expect(said).toContain("3 messages were not sent. They stand in the message box");
    expect(said).not.toContain("/model");
    expect(takeUnsentWords(folder, env)).toBe(
      "fix the login page\nand then the cart\nthe footer too",
    );
  });

  it("a message of the first screen that has gone out is not kept", async () => {
    const chat = await open({ initialSubmits: [{ text: "fix the login page" }] });
    await vi.waitFor(() => expect(chat.sent).toEqual(["fix the login page"]));
    expect(leaveUnsentWords(env)).toBe("");
  });

  it("Ctrl+C takes the words out of the box, and what leaves right behind it keeps them", async () => {
    const chat = await open();
    await chat.press("fix the login page", "\u0003");
    expect(chat.box()).not.toContain("login");
    expect(leaveUnsentWords(env)).toContain("\n  fix the login page\n");
    expect(takeUnsentWords(folder, env)).toBe("fix the login page");
    cleanup();
    // Somebody who stays has cleared them.
    const stays = await open();
    await stays.press("fix the login page", "\u0003");
    const clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + 5_000);
    expect(leaveUnsentWords(env)).toBe("");
    clock.mockRestore();
  });

  it("a Ctrl+C on the first screen counts too, when the chat has taken its place before the next one", async () => {
    wasCleared("fix the login page");
    const chat = await open();
    await chat.press("\u0003");
    expect(leaveUnsentWords(env)).toContain("\n  fix the login page\n");
    expect(takeUnsentWords(folder, env)).toBe("fix the login page");
    cleanup();
    // Brought back and sent before the end.
    wasCleared("fix the login page");
    const sent = await open();
    await sent.press("fix the login page", "\r");
    expect(sent.sent).toEqual(["fix the login page"]);
    expect(leaveUnsentWords(env)).toBe("");
  });

  it("a half typed command is no message", async () => {
    const chat = await open();
    await chat.press("/mod");
    expect(leaveUnsentWords(env)).toBe("");
  });
});

describe("a crash", () => {
  it("keeps the message that has no answer yet, and says so", async () => {
    const chat = await open();
    await chat.press("fix the login page", "\r");
    chat.on().onStatus({ busy: true, statusLabel: "writing" });
    await chat.press("and the cart");
    await vi.waitFor(() => expect(chat.frame()).toContain("Esc stops"));
    expect(leaveUnsentWords(env, { isCrash: true })).toBe(
      "2 messages are kept. They stand in the message box when you start here again.\n  fix the login page\n  and the cart\n",
    );
  });
});

describe("the end of a chat with a saved turn", () => {
  it("leaves in its box what the first Ctrl+C took out of it", async () => {
    bindLiveChatSession({}, { sessionId: "chat-1", recordId: "record-1" });
    const drafts = memoryComposerDraftStore();
    const chat = await open({ composerDraftStore: drafts });
    await chat.press("fix the login page", "\r");
    expect(chat.sent).toEqual(["fix the login page"]);
    await chat.press("and the cart", "\u0003");
    expect(drafts.load("chat-1")).toBeUndefined();
    expect(leaveUnsentWords(env)).toBe(
      "1 message was not sent. The chat keeps it.\n  and the cart\n",
    );
    cleanup();
    expect(drafts.load("chat-1")?.text).toBe("and the cart");
    expect(takeUnsentWords(folder, env)).toBeUndefined();
  });
});
