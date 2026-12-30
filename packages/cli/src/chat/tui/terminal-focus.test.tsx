import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { TUI_INPUT_MODES_RESTORE } from "./entry.js";
import { createMockTuiController } from "./mock-controller.js";
import {
  FOCUS_DISABLE,
  FOCUS_ENABLE,
  noteTerminalFocus,
  terminalFocusNow,
} from "./terminal-focus.js";
import { TERMINAL_RESTORE } from "./terminal-guard.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

afterEach(() => {
  cleanup();
  noteTerminalFocus(undefined);
});
const STATUS: TuiStatus = {
  model: "opus",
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

describe("the focus of the terminal", () => {
  it("is known from what the terminal says while the chat stands, and types nothing", async () => {
    const controller = {
      ...createMockTuiController({ schedule: () => {} }),
      start: (handlers: Parameters<ChatTuiController["start"]>[0]) =>
        handlers.onStatus({ statusLabel: "ready", busy: false }),
    } as unknown as ChatTuiController;
    const view = render(
      <ChatApp
        controller={controller}
        initialStatus={STATUS}
        columns={90}
        rows={30}
        env={{ HOME: "/nowhere/focus", OMEGA_HOME: "/nowhere/focus/.omega" }}
      />,
    );
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("What should we do?"));
    expect(terminalFocusNow()).toBeUndefined();
    view.stdin.write("\u001b[O");
    await vi.waitFor(() => expect(terminalFocusNow()).toBe(false));
    view.stdin.write("\u001b[I");
    await vi.waitFor(() => expect(terminalFocusNow()).toBe(true));
    expect(view.lastFrame()).toContain("What should we do?");
    view.unmount();
  });

  it("is switched off by everything that gives the terminal back, also after a crash", () => {
    expect(FOCUS_ENABLE).toBe("\u001b[?1004h");
    for (const restore of [TERMINAL_RESTORE, TUI_INPUT_MODES_RESTORE])
      expect(restore).toContain(FOCUS_DISABLE);
  });
});
