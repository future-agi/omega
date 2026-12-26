import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

/**
 * The escape hatch every overlay and every turn must honour: a colored paste never takes the process
 * down, and Ctrl-C twice always exits — with an overlay open, with a turn running, with both.
 */

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function spyStop(controller: ChatTuiController): ReturnType<typeof vi.fn> {
  const stopSpy = vi.fn();
  const original = controller.stop.bind(controller);
  controller.stop = () => { stopSpy(); original(); };
  return stopSpy;
}

describe("terminal input escape hatch", () => {
  it("a pasted colored terminal log does not crash the TUI and lands as clean text", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));

    // `git diff --color=always | pbcopy`, then paste: SGR codes inside the bracketed paste.
    expect(() => stdin.write("\x1b[200~red \x1b[31mtext\x1b[0m done\x1b[201~")).not.toThrow();
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("red text done"));
    expect(lastFrame() ?? "").not.toContain("[31m");
    expect(lastFrame() ?? "").not.toContain("[0m");
  });

  it("an unbracketed escape sequence Ink cannot name (Ctrl-F1) is ignored instead of crashing", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    expect(() => stdin.write("\x1b[1;5P")).not.toThrow();
    stdin.write("still alive");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("still alive"));
  });

  it("Ctrl-C twice exits while the command palette is open", async () => {
    const controller = createMockTuiController({ schedule: (fn) => { fn(); } });
    const stopSpy = spyStop(controller);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write("\x10"); // Ctrl-P
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Type to search the commands"));

    stdin.write("\x03");
    await tick();
    expect(stopSpy).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ctrl+C again leaves"));
    stdin.write("\x03");
    await vi.waitFor(() => expect(stopSpy).toHaveBeenCalledTimes(1));
  });

  it("Ctrl-C stops a running turn and keeps the session; two more at the idle prompt exit", async () => {
    const queue: Array<() => void> = [];
    const controller = createMockTuiController({ schedule: (fn) => { queue.push(fn); } });
    const stopSpy = spyStop(controller);
    const interruptSpy = vi.fn();
    const originalInterrupt = controller.interrupt.bind(controller);
    controller.interrupt = () => { interruptSpy(); originalInterrupt(); };
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
    await tick();
    controller.submit("do a long thing");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/thinking|esc to interrupt|working/i));

    stdin.write("\x03");
    await vi.waitFor(() => expect(interruptSpy).toHaveBeenCalledTimes(1));
    expect(stopSpy).not.toHaveBeenCalled();
    await tick();
    stdin.write("\x03");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ctrl+C again leaves"));
    expect(stopSpy).not.toHaveBeenCalled();
    stdin.write("\x03");
    await vi.waitFor(() => expect(stopSpy).toHaveBeenCalledTimes(1));
    expect(interruptSpy).toHaveBeenCalledTimes(1);
  });
});
