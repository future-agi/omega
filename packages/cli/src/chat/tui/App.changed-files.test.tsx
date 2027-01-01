/** The quote key of the reader in the App: what it copies, and what it says. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "workspace",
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
const CTRL_T = "\u0014";

describe("ChatApp: quote an answer", () => {
  it("copies the answer on the screen from the reader and says so there", async () => {
    let handlers: TuiEventHandlers | undefined;
    const copied: string[] = [];
    const controller: ChatTuiController = {
      start(next) {
        handlers = next;
        next.onStatus(STATUS);
      },
      submit: vi.fn(),
      interrupt: vi.fn(),
      resolveApproval: vi.fn(),
      selectModel: vi.fn(),
      stop: vi.fn(),
    };
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={110}
        rows={40}
        copyToClipboard={(text) => {
          copied.push(text);
          return "clipboard";
        }}
      />,
    );
    const sees = (words: string) =>
      vi.waitFor(() => expect(lastFrame() ?? "").toContain(words), { timeout: 10_000 });
    await sees("Ask anything");
    handlers!.onMessage({ id: "u1", role: "user", text: "question" });
    handlers!.onMessage({ id: "a1", role: "assistant", text: "first line\n\nlast line\n" });
    await sees("last line");
    stdin.write(CTRL_T);
    await sees("▸─ 2 · assistant");
    await new Promise((resolve) => setTimeout(resolve, 60));
    stdin.write("c");
    await sees("✓ Copied answer 2 as a quote to the clipboard.");
    expect(copied).toEqual(["> first line\n>\n> last line"]);
  });
});
