import { afterEach, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createScriptedController } from "./stories/story-helpers.js";
import type { TuiStatus } from "./types.js";

/** Keys that the chat reads in one piece, because they were typed before it stood or while it was busy. */

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "fixture",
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
const NOT_SENT = "Not sent yet. Enter sends all of it.";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function chat() {
  const controller = createScriptedController({});
  const { lastFrame, stdin } = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={110} rows={40} />,
  );
  const frame = () => lastFrame() ?? "";
  const shows = (text: string) => vi.waitFor(() => expect(frame()).toContain(text));
  await shows("What should we do?");
  return { frame, shows, stdin, sent: () => controller.submitted.mock.calls.map(([text]) => text) };
}

it("says it again when the first screen has said it, also while the person types on, until nothing stands there", async () => {
  const controller = createScriptedController({});
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={110}
      rows={40}
      initialDraft={"say hello\nand then"}
      linesKept
    />,
  );
  await vi.waitFor(() => expect(lastFrame()).toContain("and then"));
  await wait(300);
  expect(lastFrame()).toContain(NOT_SENT);
  stdin.write("x");
  await vi.waitFor(() => expect(lastFrame()).toContain("and thenx"));
  await wait(100);
  expect(lastFrame()).toContain(NOT_SENT);
  stdin.write("\u0003");
  await vi.waitFor(() => expect(lastFrame()).not.toContain(NOT_SENT));
  expect(controller.submitted).not.toHaveBeenCalled();
});

// Nobody can know whether these lines were typed or pasted.
it.each([
  ["a message, its Enter and the next words, from before the chat stood", "say hello\nand then"],
  ["two messages from before the chat stood", "say hello\nand goodbye\n"],
  ["the same while the chat was busy", "say hello\rand then"],
])(
  "%s: nothing is sent, the chat says so, and Enter sends all of it",
  async (_name, keys) => {
    const { frame, shows, stdin, sent } = await chat();
    stdin.write(keys);
    await shows(NOT_SENT);
    await shows("say hello");
    await wait(4_300); // it does not go away by itself: the person may only look now
    expect(frame()).toContain(NOT_SENT);
    expect(sent()).toEqual([]);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]!.trim()).toBe(keys.replace(/\r/gu, "\n").trim());
    await vi.waitFor(() => expect(frame()).not.toContain(NOT_SENT));
  },
  15_000,
);

it("the sentence stays when the person types on, and Enter sends all of it", async () => {
  const { frame, shows, stdin, sent } = await chat();
  stdin.write("say hello\nand the");
  stdin.write("n");
  await shows("and then");
  await wait(100);
  expect(frame()).toContain(NOT_SENT);
  stdin.write("\r");
  await vi.waitFor(() => expect(sent()).toEqual(["say hello\nand then"]));
  await vi.waitFor(() => expect(frame()).not.toContain(NOT_SENT));
});

it("one line and its Enter is sent, as it always was", async () => {
  const { frame, stdin, sent } = await chat();
  stdin.write("say hello\n");
  await vi.waitFor(() => expect(sent()).toEqual(["say hello"]));
  expect(frame()).not.toContain(NOT_SENT);
});

it("lines without a mark are not sent when this terminal has marked a paste before, and a marked paste says nothing", async () => {
  const { frame, shows, stdin, sent } = await chat();
  stdin.write("\u001b[200~first line\rsecond line\u001b[201~");
  await shows("second line");
  await wait(100);
  expect(sent()).toEqual([]);
  expect(frame()).not.toContain(NOT_SENT);
  stdin.write("\r");
  await vi.waitFor(() => expect(sent()).toEqual(["first line\nsecond line"]));
  // As `paste-buffer` of tmux: each line would be a message of its own, and `!` at its beginning a command.
  stdin.write("one\r!two\r/three\rfour");
  await shows(NOT_SENT);
  await shows("four");
  await wait(100);
  expect(sent()).toHaveLength(1);
});
