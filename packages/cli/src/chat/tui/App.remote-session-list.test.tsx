import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import type { TuiStatus } from "./types.js";
import { createWorkspaceTuiController } from "./workspace-controller.js";

/**
 * The remote controller is a class whose methods read private fields, so the app must call each one on
 * its controller. The mock and the local controller are plain objects and do not show a detached call.
 */

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "workspace",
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

function openRemoteChat() {
  const requests: string[] = [];
  const controller = createWorkspaceTuiController({
    baseUrl: "http://127.0.0.1:8787",
    fetch: (async (input: string | URL | Request) => {
      requests.push(new URL(input instanceof Request ? input.url : input).pathname);
      return Response.json({
        conversations: [
          {
            id: "remote-chat-1",
            title: "Fix the invoice export",
            createdAt: "2026-09-23T10:00:00Z",
          },
        ],
      });
    }) as typeof fetch,
  });
  return {
    requests,
    ...render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />),
  };
}

describe("the session list of a remote chat", () => {
  it.each([
    ["/resume", "/resume"],
    ["/sessions", "/sessions"],
    ["Ctrl-X", "\x18"],
  ])("%s lists the sessions of the server", async (_name, keys) => {
    const { requests, lastFrame, stdin } = openRemoteChat();
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(keys);
    if (keys.startsWith("/")) {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`❯ ${keys.slice(1)}`));
      await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
      stdin.write("\r");
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Open a saved chat|TUI-SESSION-001/u), {
      timeout: 5_000,
    });
    expect(lastFrame() ?? "").toContain("Open a saved chat");
    expect(lastFrame() ?? "").toContain("Fix the invoice export");
    expect(requests).toContain("/workspace/conversations");
  });
});
