/** `exit`, `quit` and `help` alone in the box do what `/exit` and `/` do; beside other words they are a message. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const status: TuiStatus = {
  model: "gpt-5.6",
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

async function chat() {
  const sent: string[] = [];
  const stop = vi.fn();
  let handlers: TuiEventHandlers | undefined;
  const controller = {
    start: (given: TuiEventHandlers) => {
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
    },
    submit: (text: string) => {
      sent.push(text);
      handlers?.onStatus({ busy: true, statusLabel: "agent working" });
    },
    interrupt: () => {},
    resolveApproval: () => {},
    stop,
  } as unknown as ChatTuiController;
  const { stdin, lastFrame } = render(
    <ChatApp controller={controller} initialStatus={status} columns={110} />,
  );
  const frame = (): string => lastFrame() ?? "";
  await vi.waitFor(() => expect(frame()).toContain("What should we do?"));
  const say = async (words: string): Promise<void> => {
    stdin.write(words);
    await vi.waitFor(() => expect(frame()).toContain(words));
    stdin.write("\r");
  };
  const settle = () => handlers?.onStatus({ busy: false, statusLabel: "ready", settledTurn: true });
  return { stdin, frame, sent, stop, say, settle };
}

describe("words without a slash", () => {
  it.each(["exit", "quit", "Quit"])("%s leaves the chat and is not sent", async (word) => {
    const { say, sent, stop } = await chat();
    await say(word);
    await vi.waitFor(() => expect(stop).toHaveBeenCalled());
    expect(sent).toEqual([]);
  });

  it("help opens the `/` menu, also after a walk through the earlier messages", async () => {
    const { stdin, frame, say, sent, settle } = await chat();
    const times = (): number => frame().split("an old one").length - 1;
    await say("an old one");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    settle();
    await vi.waitFor(() => expect(frame()).toContain("What should we do?"));
    const before = times();
    stdin.write("\u001b[A");
    await vi.waitFor(() => expect(times()).toBeGreaterThan(before));
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(times()).toBe(before));
    await say("help");
    await vi.waitFor(() => expect(frame()).toMatch(/Enter chooses · Esc back/u), {
      timeout: 10_000,
    });
    expect(sent).toEqual(["an old one"]);
  });

  it("who asks for another model gets the list of models; after Esc the words are back, and Enter sends them", async () => {
    const { stdin, frame, say, sent } = await chat();
    const words = "I want to use another model";
    await say(words);
    await vi.waitFor(() => expect(frame()).not.toContain(words));
    await vi.waitFor(() => expect(frame()).toMatch(/Esc/u));
    expect(frame()).not.toContain("What should we do?");
    expect(sent).toEqual([]);
    stdin.write("\u001b");
    await vi.waitFor(() => expect(frame()).toContain(words));
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual([words]));
  });

  it("with other words beside them they are a message", async () => {
    const { say, sent, stop, settle, frame } = await chat();
    await say("help me with the exit code");
    await vi.waitFor(() => expect(sent).toEqual(["help me with the exit code"]));
    settle();
    await vi.waitFor(() => expect(frame()).toContain("What should we do?"));
    await say("quit smoking tips");
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(stop).not.toHaveBeenCalled();
  });
});
