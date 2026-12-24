import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import {
  OUTGOING_KEY_HELD_LINE,
  createOutgoingKeyCheck,
  lineReachesModel,
  maskOutgoingKeys,
} from "./outgoing-key-check.js";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { pasteMarkers } from "./paste-markers.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import { createTuiTurnQueue } from "./turn-queue.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

const KEY = "sk-proj-" + "FAKE0123456789abcdefABCDEF0123456789";
const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
});

const STATUS: TuiStatus = {
  model: "fixture",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 30));

/** Until an Enter counts as the answer to the question. */
const readTime = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 200));

describe("a message with a key in it", () => {
  function chat() {
    const controller = createMockTuiController({
      schedule: (run) => {
        run();
      },
    });
    const sent: string[] = [];
    controller.submit = (text) => {
      sent.push(text);
    };
    const view = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={120} rows={40} />,
    );
    const enter = async (): Promise<void> => {
      await settle();
      view.stdin.write("\r");
      await settle();
    };
    return { sent, view, enter, frame: () => view.lastFrame() ?? "" };
  }

  it("is held with a notice, and the same text sent again goes out with the key masked in the user's row", async () => {
    const { sent, view, enter, frame } = chat();
    await vi.waitFor(() => expect(frame()).toContain("type a task"));
    view.stdin.write(`connect ${KEY} please`);
    await vi.waitFor(() => expect(frame()).toContain("please"));
    await enter();
    await vi.waitFor(() =>
      expect(frame()).toContain("Not sent: this message has what looks like an API key"),
    );
    expect(sent).toEqual([]);
    expect(frame()).toContain(`› connect ${KEY} please`); // the draft is still in the composer
    await readTime();
    await enter();
    await vi.waitFor(() => expect(sent).toEqual([`connect ${KEY} please`]));
    await vi.waitFor(() => expect(frame()).toContain("connect [redacted] please"));
    expect(frame()).not.toContain(KEY);
  });

  it("stays in the message box while Enter is held down, with one notice", async () => {
    const { sent, view, enter, frame } = chat();
    await vi.waitFor(() => expect(frame()).toContain("type a task"));
    view.stdin.write(`connect ${KEY} please`);
    await vi.waitFor(() => expect(frame()).toContain("please"));
    await settle();
    for (let i = 0; i < 40; i += 1) {
      view.stdin.write("\r");
      await new Promise((resolve) => setTimeout(resolve, 33));
    }
    expect(sent).toEqual([]);
    expect(frame()).toContain(`› connect ${KEY} please`);
    expect(frame().split("Not sent: this message has")).toHaveLength(2);
    view.stdin.write("!"); // typed on: it is still the same draft
    await vi.waitFor(() => expect(frame()).toContain(`› connect ${KEY} please!`));
    await enter();
    await readTime();
    await enter();
    await vi.waitFor(() => expect(sent).toEqual([`connect ${KEY} please!`]));
  });

  it.each([
    ["Enters", "\r\r\r", true],
    ["Kitty Enters", "\x1b[13u\x1b[13u", true],
    ["Kitty Enters, pastes not marked,", "\x1b[13u\x1b[13u", false],
  ])("stays in the message box when several %s come in one read", async (_, enters, marks) => {
    const marked = vi.spyOn(pasteMarkers, "known").mockReturnValue(marks);
    try {
      const { sent, view, enter, frame } = chat();
      await vi.waitFor(() => expect(frame()).toContain("type a task"));
      view.stdin.write(`connect ${KEY} please`);
      await vi.waitFor(() => expect(frame()).toContain("please"));
      await settle();
      for (let i = 0; i < 3; i += 1) {
        view.stdin.write(enters);
        await new Promise((resolve) => setTimeout(resolve, 33));
      }
      expect(sent).toEqual([]);
      expect(frame()).toContain(`› connect ${KEY} please`);
      expect(frame().split("Not sent: this message has")).toHaveLength(2);
      await readTime();
      await enter();
      await vi.waitFor(() => expect(sent).toEqual([`connect ${KEY} please`]));
    } finally {
      marked.mockRestore();
    }
  });

  it("stays in the message box while Ctrl-S is held down in a running turn", async () => {
    const steered: string[] = [];
    const controller = Object.assign(createMockTuiController({ schedule: (run) => run() }), {
      turnQueue: createTuiTurnQueue(),
      start(handlers: TuiEventHandlers) {
        handlers.onStatus({ busy: true, statusLabel: "agent working" });
      },
      steer: (text: string) => {
        steered.push(text);
        return { registered: true, receipt: "steering in" };
      },
      steerMember: () => ({ registered: false, receipt: "" }),
      takePendingSteers: () => [],
    });
    const view = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={120} rows={40} />,
    );
    const frame = (): string => view.lastFrame() ?? "";
    await vi.waitFor(() => expect(frame()).toMatch(/working/i));
    await settle();
    view.stdin.write(`connect ${KEY} please`);
    await vi.waitFor(() => expect(frame()).toContain("please"));
    await settle();
    for (let i = 0; i < 40; i += 1) {
      view.stdin.write("\u0013");
      await new Promise((resolve) => setTimeout(resolve, 33));
    }
    expect(steered).toEqual([]);
    expect(frame()).toContain(`› connect ${KEY} please`);
    expect(frame().split("Not sent: this message has")).toHaveLength(2);
    await readTime();
    view.stdin.write("\u0013");
    await vi.waitFor(() => expect(steered).toEqual([`connect ${KEY} please`]));
  });

  it("is one question when the message was also begun right after a command", async () => {
    const { sent, view, frame } = chat();
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    await vi.waitFor(() => expect(frame()).toContain("type a task"));
    view.stdin.write("/setup\r");
    await pause(250);
    for (const letter of "say what is wrong with ") {
      view.stdin.write(letter);
      await pause(20);
    }
    await pause(1_000);
    view.stdin.write(KEY);
    await vi.waitFor(() => expect(frame()).toContain(KEY.slice(-6)));
    await settle();
    view.stdin.write("\r");
    await vi.waitFor(() =>
      expect(frame()).toContain("Not sent: this message has what looks like an API key"),
    );
    await pause(100);
    expect(sent).toEqual([]);
    expect(frame()).not.toContain("this was typed right after the command");
    await readTime();
    view.stdin.write("\r"); // at once, or behind the command while it still runs
    await vi.waitFor(() => expect(frame()).toContain("say what is wrong with [redacted]"));
  });

  it("stays in the message box when it was typed while the chat started and another message came after it", async () => {
    const controller = createMockTuiController({ schedule: (run) => run() });
    const sent: string[] = [];
    controller.submit = (text) => {
      sent.push(text);
    };
    const view = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={120}
        rows={40}
        initialSubmits={[{ text: `connect ${KEY} please` }, { text: "second message" }]}
        initialDraft="not sent yet"
      />,
    );
    await vi.waitFor(() => expect(sent).toEqual(["second message"]));
    await vi.waitFor(() => expect(view.lastFrame()).toContain(OUTGOING_KEY_HELD_LINE.slice(0, 40)));
    await vi.waitFor(() => expect(view.lastFrame()).toContain("not sent yet"));
    expect(view.lastFrame()).toContain(`› connect ${KEY} please`);
  });

  it("is held when the key is inside a collapsed paste", async () => {
    const { sent, view, enter, frame } = chat();
    await vi.waitFor(() => expect(frame()).toContain("type a task"));
    view.stdin.write(
      Array.from({ length: 20 }, (_, i) => (i === 12 ? `api: ${KEY}` : `line ${i}`)).join("\n"),
    );
    await vi.waitFor(() => expect(frame()).toContain("[pasted 20 lines"));
    await enter();
    await vi.waitFor(() => expect(frame()).toContain("Not sent:"));
    expect(sent).toEqual([]);
    expect(frame()).toContain("[pasted 20 lines");
    await readTime();
    await enter();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toContain(KEY);
  });
});

describe("the outgoing key check", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks once per text and starts over for any other text", () => {
    const check = createOutgoingKeyCheck();
    expect(check.holds(`a ${KEY}`)).toBe(true);
    expect(check.holds(`a ${KEY} b`)).toBe(true);
    expect(check.holds(`a ${KEY} b`)).toBe(false);
    expect(check.holds(`a ${KEY} b`)).toBe(true); // a later message with it asks again
    expect(check.holds("plain")).toBe(false);
  });

  it("takes the same text as the answer once no Enter came for a while", () => {
    vi.useFakeTimers();
    const check = createOutgoingKeyCheck();
    expect(check.waits(`a ${KEY}`)).toBe(false);
    for (const question of [check.holds, check.asks]) {
      expect(question(`a ${KEY}`)).toBe(true);
      expect(check.waits(`b ${KEY}`)).toBe(false);
      for (let i = 0; i < 40; i += 1) {
        vi.advanceTimersByTime(33);
        expect(check.waits(`a ${KEY}`)).toBe(true);
      }
      vi.advanceTimersByTime(CONSENT_SHORTCUT_ARM_MS + 50);
      expect(check.waits(`a ${KEY}`)).toBe(false);
      expect(check.holds(`a ${KEY}`)).toBe(false);
    }
  });

  it.each([
    "why does OPENAI_API_KEY=... fail?",
    "fix token=foo parsing in api.ts",
    "look at commit 357c5bf29d9b4eac44d0052a59f08c981f4687b8",
    "api_key: process.env.OPENAI_API_KEY",
    "rename sk-test to sk-demo",
  ])("lets ordinary work text through: %s", (text) => {
    expect(createOutgoingKeyCheck().holds(text)).toBe(false);
    expect(maskOutgoingKeys(text)).toBe(text);
  });

  it("covers lines that reach the model, not local commands", () => {
    expect(lineReachesModel("hello", false)).toBe(true);
    expect(lineReachesModel("/unknown words", true)).toBe(true);
    expect(lineReachesModel("/model x", false)).toBe(false);
    expect(lineReachesModel("!npm test", false)).toBe(false);
    expect(OUTGOING_KEY_HELD_LINE).toContain("press Enter again");
  });
});
