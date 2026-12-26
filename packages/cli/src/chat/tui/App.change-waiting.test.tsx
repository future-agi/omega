/** ↑ in an empty box takes the message that waits last back out, so that a change does not send it twice. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { EMPTY_WHILE_IT_WORKS } from "./message-box.test-helper.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createTuiTurnQueue } from "./turn-queue.js";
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
const UP = "\u001b[A";

async function working() {
  const turnQueue = createTuiTurnQueue();
  let handlers: TuiEventHandlers | undefined;
  const controller = {
    turnQueue,
    start: (given: TuiEventHandlers) => {
      handlers = given;
      given.onStatus({ statusLabel: "ready", busy: false });
    },
    submit: () => handlers?.onStatus({ busy: true, statusLabel: "agent working" }),
    interrupt: () => {},
    resolveApproval: () => {},
    stop: () => {},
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
    await vi.waitFor(() => expect(frame()).toMatch(EMPTY_WHILE_IT_WORKS));
  };
  await say("the first job");
  const waiting = () => turnQueue.snapshot().items.map(({ input }) => input);
  return { stdin, frame, say, waiting, turnQueue };
}

describe("a message that waits", () => {
  it("↑ takes the last one out, and Enter puts the changed one in its place", async () => {
    const { stdin, frame, say, waiting } = await working();
    await say("then the tests");
    await say("then the notes");
    await vi.waitFor(() => expect(waiting()).toEqual(["then the tests", "then the notes"]));
    stdin.write(UP);
    await vi.waitFor(() => expect(waiting()).toEqual(["then the tests"]));
    stdin.write(" and the page");
    await vi.waitFor(() => expect(frame()).toContain("then the notes and the page"));
    stdin.write("\r");
    await vi.waitFor(() =>
      expect(waiting()).toEqual(["then the tests", "then the notes and the page"]),
    );
  });

  it("↑ in a box with text, and ↑ when nothing waits, go through the earlier messages", async () => {
    const { stdin, frame, say, waiting } = await working();
    stdin.write(UP);
    await vi.waitFor(() => expect(frame().match(/the first job/gu)?.length).toBeGreaterThan(1));
    stdin.write("\u0015");
    await say("then the tests");
    await vi.waitFor(() => expect(waiting()).toEqual(["then the tests"]));
    stdin.write("half a");
    await vi.waitFor(() => expect(frame()).toContain("half a"));
    stdin.write(UP);
    await vi.waitFor(() => expect(frame()).not.toContain("half a"));
    expect(waiting()).toEqual(["then the tests"]);
  });

  it("a command that waits stays where it is", async () => {
    const { stdin, waiting, turnQueue } = await working();
    turnQueue.add("then the tests");
    turnQueue.add("/status", "/status", { run: "slash" });
    stdin.write(UP);
    await vi.waitFor(() => expect(waiting()).toEqual(["/status"]));
  });
});
