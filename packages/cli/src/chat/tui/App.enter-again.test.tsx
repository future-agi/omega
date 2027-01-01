import { afterEach, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { WRITING_OVER_MS } from "./consent-gesture.js";
import { SECOND_TAP_MS } from "./held-key.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createScriptedController } from "./stories/story-helpers.js";
import type { TuiStatus } from "./types.js";
import { KEY_ALONE_MS } from "./typing-pause.js";

/** An Enter right behind the answer to a card, while a message waits in the box. */

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

// Each test waits three seconds until a message is no longer being written, beside what the app needs to draw.
vi.setConfig({ testTimeout: 20_000 });
const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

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
const AGAIN = "Not sent yet. Enter sends it.";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function chatWithCard(draft: string) {
  const resolveApproval = vi.fn(async () => undefined);
  const controller = createScriptedController({ resolveApproval });
  const { lastFrame, stdin } = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={40} />,
  );
  const frame = () => lastFrame() ?? "";
  const shows = (text: string) => vi.waitFor(() => expect(frame()).toContain(text), 5_000);
  await shows("Ask anything");
  if (draft !== "") {
    stdin.write(draft);
    await shows(draft);
  }
  controller.fire((handlers) =>
    handlers.onApproval({
      id: "ap-1",
      command: "make deploy",
      risk: "high",
      detail: "Deploys.",
      kind: "command",
      requestedAt: new Date().toISOString(),
      allowedDecisions: ["once", "deny"],
    }),
  );
  await shows("make deploy");
  await wait(WRITING_OVER_MS + 200); // before that a digit alone can belong to the message
  const answer = async (key: string) => {
    stdin.write(key);
    await vi.waitFor(() => expect(resolveApproval).toHaveBeenCalledTimes(1), KEY_ALONE_MS + 1_000);
    await vi.waitFor(() => expect(frame()).not.toContain("make deploy"));
  };
  return { controller, stdin, frame, shows, answer };
}

it.each([
  ["1", "1"],
  ["Esc", "\u001b"],
])("Enter sends it a third of a second behind the answer (%s)", async (_name, key) => {
  const { controller, stdin, frame, answer } = await chatWithCard("then the docs");
  await answer(key);
  await wait(SECOND_TAP_MS + 30);
  stdin.write("\r");
  await vi.waitFor(() => expect(controller.submitted.mock.calls.flat()).toContain("then the docs"));
  expect(frame()).not.toContain(AGAIN);
});

it("a second tap right behind the answer does not send it, says so, and the next one sends it", async () => {
  const { controller, stdin, frame, shows, answer } = await chatWithCard("then the docs");
  // No time passes between the two taps, however long this machine takes to draw what is behind the card.
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  await answer("\u001b");
  stdin.write("\r");
  await shows(AGAIN);
  clock.mockRestore();
  expect(controller.submitted).not.toHaveBeenCalled();
  await wait(SECOND_TAP_MS + 30);
  stdin.write("\r");
  await vi.waitFor(() => expect(controller.submitted.mock.calls.flat()).toContain("then the docs"));
  await vi.waitFor(() => expect(frame()).not.toContain(AGAIN));
});

it("says nothing when no message waits, also not about the one that is typed next", async () => {
  const { controller, stdin, frame, shows, answer } = await chatWithCard("");
  await answer("1");
  stdin.write("\r");
  await wait(100);
  for (const letter of "hello") stdin.write(letter);
  await shows("hello");
  expect(frame()).not.toContain(AGAIN);
  stdin.write("\r");
  await vi.waitFor(() => expect(controller.submitted.mock.calls.flat()).toContain("hello"));
});
