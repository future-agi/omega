/**
 * The start card (`how do you want to start?`) covers the prompt, and a slash command typed at it runs as in the
 * chat. A command that opens a panel used to open it BEHIND the card: nothing changed on screen, and the panel
 * appeared after Esc closed the card.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "echo",
  keylessFallback: true,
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
const CARD = "how do you want to start?";
const env = { OMEGA_HOME: "/nonexistent/omega-home" } as NodeJS.ProcessEnv;

describe("a slash command typed at the start card", () => {
  it.each([
    ["/model", "select model"],
    ["/theme", "enter keep"],
  ])(
    "%s opens its panel in front of the card, and Esc returns to the card",
    async (command, panel) => {
      const controller = createMockTuiController({
        schedule: (fn) => {
          fn();
        },
      });
      const { stdin, lastFrame } = render(
        <ChatApp
          controller={controller}
          initialStatus={STATUS}
          onboarding
          columns={100}
          rows={40}
          env={env}
        />,
      );
      const frame = (): string => lastFrame() ?? "";
      await vi.waitFor(() => expect(frame()).toContain(CARD));
      stdin.write(command);
      await new Promise((resolve) => setTimeout(resolve, 60));
      stdin.write("\r");
      await vi.waitFor(() => expect(frame()).toContain(panel));
      expect(frame()).not.toContain(CARD);
      await new Promise((resolve) => setTimeout(resolve, 60));
      stdin.write(String.fromCharCode(27));
      await vi.waitFor(() => expect(frame()).toContain(CARD));
      expect(frame()).not.toContain(panel);
    },
  );
});

describe("the welcome box above the start card", () => {
  it.each([
    [true, STATUS],
    [false, { ...STATUS, keylessFallback: false, model: "gpt-4o", vendor: "openai" }],
  ])(
    "says that no model is connected, and how to connect one, only when that is so (%s)",
    async (said, initialStatus) => {
      const { lastFrame } = render(
        <ChatApp
          controller={createMockTuiController()}
          initialStatus={initialStatus}
          onboarding
          launchedWithoutModel
          columns={80}
          rows={40}
          env={env}
        />,
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(CARD));
      const frame = lastFrame() ?? "";
      expect(frame.includes("no AI model connected yet — /login connects one")).toBe(said);
      expect(frame.includes("explain this repo")).toBe(!said);
    },
  );
});
