import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

afterEach(cleanup);
const status = (providerId: string): TuiStatus => ({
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
  providerId,
});

/** What the chat shows after `line`, without colours and with single spaces. */
async function after(line: string, providerId: string, words: string): Promise<string> {
  const controller = {
    ...createMockTuiController({ schedule: () => {} }),
    start: (handlers: Parameters<ChatTuiController["start"]>[0]) =>
      handlers.onStatus({ statusLabel: "ready", busy: false, providerId }),
    workflowMode: () => "auto",
    setWorkflowMode: () => undefined,
  } as unknown as ChatTuiController;
  const view = render(
    <ChatApp
      controller={controller}
      initialStatus={status(providerId)}
      columns={100}
      rows={60}
      env={{ HOME: "/nowhere/workflow", OMEGA_HOME: "/nowhere/workflow/.omega" }}
    />,
  );
  // eslint-disable-next-line no-control-regex
  const screen = (): string =>
    (view.lastFrame() ?? "").replace(/\u001b\[[0-9;?]*[a-zA-Z]/gu, "").replace(/\s+/gu, " ");
  await vi.waitFor(() => expect(screen()).toContain("What should we do?"));
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
  view.stdin.write(line);
  await vi.waitFor(() => expect(screen()).toContain(line));
  await pause(60);
  if (/esc(?: dismiss)?|Esc back/u.test(screen())) view.stdin.write("\u001b"); // the list of commands closes
  await pause(COMPOSER_ALT_ENTER_MS + 60);
  view.stdin.write("\r");
  await vi.waitFor(() => expect(screen()).toContain(words), { timeout: 5_000 });
  return screen();
}

describe("/workflow in the chat", () => {
  it("shows the modes, and where Omega only chats that none starts agents", async () => {
    expect(
      await after("/society-mode status", "openai", "How your next messages run: auto"),
    ).not.toContain("only chats");
    cleanup();
    await after("/society-mode status", "claude-code", "so no mode starts agents.");
    cleanup();
    await after("/workflow elastic", "claude-code", "Your next messages run with elastic");
  }, 30_000);
});
