import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { readTuiExitEpilogue } from "./exit-epilogue.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiStatus } from "./types.js";

const STATUS: TuiStatus = {
  model: "claude-opus-5-6",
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
const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
});

describe("the text at the end of the chat", () => {
  it.each([false, true])(
    "says from memory what ends with it, and does not ask the system: with a task %s",
    async (hasTasks) => {
      const processesNow = () =>
        hasTasks
          ? [
              {
                id: "bg-1",
                kind: "background-task" as const,
                label: "build the report",
                status: "running" as const,
              },
            ]
          : [];
      const listProcesses = vi.fn(processesNow);
      const base = createMockTuiController({
        schedule: (fn) => {
          fn();
        },
      });
      const controller = {
        ...base,
        hasBackgroundTasks: () => hasTasks,
        processesNow,
        listProcesses,
        listProcessesAsync: async () => [],
      } as typeof base;
      const { lastFrame } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100} />,
      );
      await vi.waitFor(() => {
        expect(lastFrame() ?? "").toContain("Ask anything");
      });
      listProcesses.mockClear();
      const text = readTuiExitEpilogue(controller);
      expect(text.includes("Stopped with this chat: the task “build the report”")).toBe(hasTasks);
      expect(listProcesses).not.toHaveBeenCalled();
    },
  );
});
