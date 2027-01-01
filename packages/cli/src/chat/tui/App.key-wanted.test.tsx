/** `/connect` needs a key: it is asked for in a field that never shows it, and nobody but the asker gets it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
const STATUS: TuiStatus = {
  model: "model",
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
afterEach(() => cleanup());

it("the status line no longer says that a server does not answer once /connect has loaded it", async () => {
  const controller = createMockTuiController({ schedule: () => {} });
  const start = vi.spyOn(controller, "start");
  let status: "failed" | "running" = "failed";
  const listProcesses = () => [{ id: "mcp:shop", kind: "mcp" as const, label: "shop", status }];
  const app = render(
    <ChatApp
      controller={{ ...controller, start: controller.start, listProcesses }}
      initialStatus={STATUS}
      columns={100}
    />,
  );
  await vi.waitFor(() => expect(app.lastFrame() ?? "").toContain("shop does not answer"));
  status = "running";
  (start.mock.calls[0]![0] as TuiEventHandlers).onServersChanged!();
  await vi.waitFor(() => expect(app.lastFrame() ?? "").not.toContain("does not answer"));
});

describe("a key that /connect asks for", () => {
  const open = async () => {
    const controller = createMockTuiController({ schedule: () => {} });
    const start = vi.spyOn(controller, "start");
    const storeMcpSecret = vi.fn();
    const app = render(
      <ChatApp
        controller={{ ...controller, start: controller.start, storeMcpSecret }}
        initialStatus={STATUS}
        columns={100}
      />,
    );
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    const handlers = start.mock.calls[0]![0] as TuiEventHandlers;
    const answer = vi.fn();
    handlers.onKeyWanted!({ name: "SHOP_TOKEN", help: "The key of your shop.", answer });
    await vi.waitFor(() =>
      expect(app.lastFrame() ?? "").toContain("Paste the value of SHOP_TOKEN"),
    );
    return { ...app, answer, handlers, storeMcpSecret };
  };

  it("goes to the asker unseen, and the chat says nothing about it", async () => {
    const { stdin, lastFrame, answer, storeMcpSecret } = await open();
    expect(lastFrame()).toContain("The key of your shop.");
    stdin.write("made-up-value");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•••••"));
    expect(lastFrame()).not.toContain("made-up-value");
    stdin.write("\r");
    await vi.waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith("made-up-value"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    expect(lastFrame()).not.toContain("stored a secret");
    expect(storeMcpSecret).not.toHaveBeenCalled();
  });

  it("is not there when the person goes back, or when another key is asked for", async () => {
    const { stdin, lastFrame, answer, handlers } = await open();
    const second = vi.fn();
    handlers.onKeyWanted!({ name: "OTHER_TOKEN", answer: second });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Paste the value of OTHER_TOKEN"));
    expect(answer).toHaveBeenCalledExactlyOnceWith(undefined);
    stdin.write("\u001b");
    await vi.waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(undefined));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
  });
});
