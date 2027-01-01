/** One Esc does not take away what somebody has written: the first says what the second one does. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { ESC_AGAIN, ESC_AGAIN_MS } from "./esc-again.js";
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
  mode: "default",
  workspacePath: "/work/shop",
};
const ESC = "\u001b";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const TEXT = "five rows that took a while";

async function typed(rows = 40, more: Partial<TuiStatus> = {}) {
  const sent: string[] = [];
  const controller = {
    start: (handlers: TuiEventHandlers) => handlers.onStatus({ statusLabel: "ready", busy: false }),
    submit: (text: string) => sent.push(text),
    interrupt: () => {},
    resolveApproval: () => {},
    stop: () => {},
  } as unknown as ChatTuiController;
  const { stdin, lastFrame } = render(
    <ChatApp
      controller={controller}
      initialStatus={{ ...status, ...more }}
      columns={100}
      rows={rows}
    />,
  );
  const frame = (): string => lastFrame() ?? "";
  await vi.waitFor(() => expect(frame()).toContain("Ask anything"));
  stdin.write(TEXT);
  await vi.waitFor(() => expect(frame()).toContain(TEXT));
  await pause(80);
  return { stdin, frame, sent };
}

describe("Esc in a box with text", () => {
  it("the first one keeps the text and says so without moving a row, the second one clears", async () => {
    const { stdin, frame } = await typed();
    const lines = (): string[] => frame().replace(/▍/gu, " ").split("\n"); // the cursor blinks
    const before = lines();
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain(ESC_AGAIN));
    expect(frame()).toContain(TEXT);
    const after = lines();
    expect(after).toHaveLength(before.length);
    const speaks = after.findIndex((row) => row.includes(ESC_AGAIN)); // only the last row of the box
    expect(after.filter((_, at) => at !== speaks)).toEqual(before.filter((_, at) => at !== speaks));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain(TEXT));
    expect(frame()).not.toContain(ESC_AGAIN);
  });

  it("the permission level stays on the screen in a low window", async () => {
    const { stdin, frame } = await typed(16);
    expect(frame()).toContain("asks first");
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain(ESC_AGAIN));
    expect(frame()).toContain("asks first");
  });

  it("two quick taps clear it", async () => {
    const { stdin, frame } = await typed();
    stdin.write(ESC);
    await pause(15);
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain(TEXT));
  });

  it("any other key takes the sentence away, and the next Esc is a first one again", async () => {
    const { stdin, frame, sent } = await typed();
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain(ESC_AGAIN));
    stdin.write("!");
    await vi.waitFor(() => expect(frame()).toContain(`${TEXT}!`));
    await vi.waitFor(() => expect(frame()).not.toContain(ESC_AGAIN));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain(ESC_AGAIN));
    expect(frame()).toContain(`${TEXT}!`);
    await pause(80);
    stdin.write("\r"); // the message is still there to be sent
    await vi.waitFor(() => expect(sent).toEqual([`${TEXT}!`]));
  });

  it("after a while the sentence is gone, and with it what it promised", async () => {
    const { stdin, frame } = await typed();
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain(ESC_AGAIN));
    await pause(ESC_AGAIN_MS + 100);
    await vi.waitFor(() => expect(frame()).not.toContain(ESC_AGAIN));
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).toContain(ESC_AGAIN));
    expect(frame()).toContain(TEXT);
  }, 15_000);
});
