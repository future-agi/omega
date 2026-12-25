import { Text } from "ink";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { savedChatId, useUpdateLine, type UpdateLineInput } from "./use-update-line.js";

const found = vi.hoisted(() => ({ versions: [] as string[], opened: 0 }));
vi.mock("../../chat-command/update-notice.js", () => ({
  openChatUpdateWatch: async () => {
    found.opened += 1;
    return {
      poll: () => {
        const version = found.versions.shift();
        return version === undefined ? undefined : (chat?: string) => `${version} for ${chat}`;
      },
    };
  },
}));

const { render, cleanup } = createTrackedInkRenderer();
beforeEach(() => {
  vi.useFakeTimers();
  found.versions = ["1.12.0"];
  found.opened = 0;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function screen(first: Partial<UpdateLineInput> = {}) {
  const said: string[] = [];
  let draft = "";
  const Line = (input: Partial<UpdateLineInput>) => {
    useUpdateLine({
      enabled: true,
      cwd: "/",
      env: {},
      busy: false,
      readDraft: () => draft,
      savedChat: () => "chat-7",
      say: (line) => said.push(line),
      ...input,
    });
    return <Text>chat</Text>;
  };
  const { rerender } = render(<Line {...first} />);
  return {
    said,
    type: (text: string) => (draft = text),
    now: (input: Partial<UpdateLineInput>) => rerender(<Line {...input} />),
    wait: (ms: number) => vi.advanceTimersByTimeAsync(ms),
  };
}

describe("the update line in the full screen", () => {
  it("is said once, in a quiet moment after the start", async () => {
    const chat = screen();
    await chat.wait(10_000);
    expect(chat.said).toEqual(["1.12.0 for chat-7"]);
    await chat.wait(10 * 60_000);
    expect(chat.said).toHaveLength(1);
  });

  it("waits while something runs or a question is open, and says it afterwards", async () => {
    const chat = screen({ busy: true });
    await chat.wait(10 * 60_000);
    expect(chat.said).toEqual([]);
    chat.now({ busy: false });
    await chat.wait(1_000);
    expect(chat.said).toHaveLength(1);
  });

  it("waits while text stands in the message box, and for a moment after it is gone", async () => {
    const chat = screen();
    chat.type("half a message");
    await chat.wait(10 * 60_000);
    expect(chat.said).toEqual([]);
    chat.type("");
    await chat.wait(2_000);
    expect(chat.said).toEqual([]);
    await chat.wait(3_000);
    expect(chat.said).toHaveLength(1);
  });

  it("names the newest version when two came out while it waited", async () => {
    found.versions = ["1.12.0", "1.13.0"];
    const chat = screen({ busy: true });
    await chat.wait(5 * 60_000);
    chat.now({ busy: false });
    await chat.wait(1_000);
    expect(chat.said).toEqual(["1.13.0 for chat-7"]);
  });

  it("does not look in a demo or in a chat that runs somewhere else", async () => {
    const chat = screen({ enabled: false });
    await chat.wait(10 * 60_000);
    expect([found.opened, chat.said.length]).toEqual([0, 0]);
  });
});

describe("the chat that the line can open again", () => {
  const saved = { recordId: "chat-1", sessionId: "s-1" };
  const message = (text: string, role = "user") => ({ role, text });
  it("is one with a saved message", () => {
    expect(savedChatId(saved, [message("hello")])).toBe("s-1");
    expect(savedChatId(saved, [message("/help"), message("!ls"), message("hi", "system")])).toBe(
      undefined,
    );
    expect(savedChatId({ ...saved, recordId: "chat-ephemeral-1" }, [message("hello")])).toBe(
      undefined,
    );
    expect(savedChatId(undefined, [message("hello")])).toBeUndefined();
  });
});
