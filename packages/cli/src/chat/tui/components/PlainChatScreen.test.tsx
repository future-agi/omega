import { render } from "ink-testing-library";
import { Text } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLiveStreamStore } from "../live-stream-store.js";
import type { TuiMessage } from "../types.js";
import {
  PLAIN_SCREEN_KEYS,
  PlainChatScreen,
  plainMessageText,
  type PlainChatScreenProps,
} from "./PlainChatScreen.js";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
afterEach(() => vi.restoreAllMocks());

function open(props: Partial<PlainChatScreenProps> = {}) {
  let text = "";
  const listeners = new Set<() => void>();
  const set = (next: string): void => {
    text = next;
    for (const listener of listeners) listener();
  };
  const live = createLiveStreamStore();
  const onSubmit = vi.fn((_sent: string) => set(""));
  const all: PlainChatScreenProps = {
    messages: [],
    from: 0,
    resetKey: 0,
    live,
    tools: [],
    busy: false,
    queued: 0,
    columns: 80,
    rows: 24,
    fullscreen: false,
    menuOpen: false,
    draft: {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      getPaintedText: () => text,
    },
    onType: (more) => set(text + more),
    onErase: () => set(text.slice(0, -1)),
    onSubmit,
    ...props,
  };
  const app = render(<PlainChatScreen {...all} />);
  return {
    ...app,
    live,
    onSubmit,
    draft: () => text,
    set,
    frame: () => app.lastFrame() ?? "",
    again: (next: Partial<PlainChatScreenProps>) =>
      app.rerender(<PlainChatScreen {...all} {...next} />),
  };
}

const TURN: readonly TuiMessage[] = [
  { id: "1", role: "user", text: "first question" },
  { id: "2", role: "assistant", text: "first answer" },
  { id: "3", role: "user", text: "second question" },
];

describe("the plain screen", () => {
  it("writes the messages from the given one on, and the answer that is still coming", async () => {
    const screen = open({
      messages: TURN,
      from: 2,
      busy: true,
      statusLabel: "thinking",
      queued: 2,
    });
    screen.live.appendDelta("the answer so far");
    await pause(30);
    expect(screen.frame()).toContain("you: second question");
    expect(screen.frame()).not.toContain("first question");
    expect(screen.frame()).toContain("omega: the answer so far");
    expect(screen.frame()).toContain("-- working: thinking · 2 queued");
    expect(screen.frame()).toContain(PLAIN_SCREEN_KEYS);
  });

  it("full screen: shows the newest rows and never more than the window has", async () => {
    const messages = Array.from(
      { length: 60 },
      (_, i): TuiMessage => ({ id: `m${i}`, role: "assistant", text: `row ${i}.` }),
    );
    const screen = open({ messages, fullscreen: true, rows: 16 });
    await pause(30);
    expect(screen.frame()).toContain("row 59.");
    expect(screen.frame()).not.toContain("row 0.");
    expect(screen.frame()).toContain(PLAIN_SCREEN_KEYS);
    expect(screen.frame().split("\n").length).toBeLessThanOrEqual(16);
  });

  it("types, erases and sends; a pasted line break sends nothing", async () => {
    const screen = open();
    for (const key of ["h", "i", "x", "\u007f"]) {
      screen.stdin.write(key);
      await pause(20);
    }
    expect(screen.draft()).toBe("hi");
    screen.stdin.write("\r");
    await pause(20);
    expect(screen.onSubmit).not.toHaveBeenCalled(); // meant for the screen before this one
    await pause(700);
    screen.stdin.write("\u001b[200~ one\rtwo\u001b[201~");
    await pause(40);
    expect(screen.onSubmit).not.toHaveBeenCalled();
    expect(screen.draft()).toBe("hi one\ntwo");
    screen.stdin.write("\r");
    await pause(40);
    expect(screen.onSubmit).toHaveBeenCalledExactlyOnceWith("hi one\ntwo");
  });

  it("a card has the keys while it is open, and one that cannot be drawn is reported once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const onFail = vi.fn();
    const screen = open({ approval: { id: "a", card: <Text>may it run?</Text>, onFail } });
    screen.stdin.write("y");
    await pause(30);
    expect(screen.frame()).toContain("may it run?");
    expect(screen.draft()).toBe("");
    const Broken = (): never => {
      throw new Error("no card");
    };
    screen.again({ approval: { id: "b", card: <Broken />, onFail } });
    await pause(30);
    expect(onFail).toHaveBeenCalledOnce();
    expect(screen.frame()).toContain(PLAIN_SCREEN_KEYS);
  });

  it("says that an open menu cannot be shown", () => {
    expect(open({ menuOpen: true }).frame()).toContain(
      "A menu or form is open that this plain screen cannot show.",
    );
  });

  it("an entry that cannot be read costs that entry only", () => {
    const broken = {
      id: "x",
      role: "assistant",
      get text(): string {
        throw new Error("no text");
      },
    } as const;
    const frame = open({ messages: [broken, TURN[0]!] }).frame();
    expect(frame).toContain("(this entry cannot be shown here)");
    expect(frame).toContain("first question");
  });

  it("shows a step with its result, without terminal codes", () => {
    const output = Array.from({ length: 9 }, (_, i) => `row ${i}`).join("\n");
    expect(
      plainMessageText({
        id: "t",
        role: "tool",
        text: "",
        tool: { name: "shell", state: "ok", detail: "ls\u001b[31m", output },
      }),
    ).toBe(
      "[done] shell ls\n  row 0\n  row 1\n  row 2\n  row 3\n  row 4\n  row 5\n  … 3 more lines",
    );
  });
});
