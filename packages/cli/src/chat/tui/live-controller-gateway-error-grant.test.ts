// Omega's own model clients turn on the gateway-status resend grant (resendGatewayErrorStatus); the core default is off.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRetryingModelProvider, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";

useOwnOmegaHome();

vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return { ...core, createRetryingModelProvider: vi.fn(core.createRetryingModelProvider) };
});

describe("live chat controller gateway-status resend grant", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    if (controller !== undefined) { await (controller.shutdown?.() ?? Promise.resolve(controller.stop())); controller = undefined; }
    if (ws !== undefined) { await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); ws = undefined; }
  });

  it("the live chat provider asks for the gateway-status resend grant", async () => {
    vi.mocked(createRetryingModelProvider).mockClear();
    ws = await mkdtemp(path.join(tmpdir(), "omega-grant-"));
    const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate() { return { content: "ok" }; } };
    const live = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
      args: ["--model", "fixture", "--no-society-auto"],
      workspaceRoot: ws
    });
    controller = live;
    const events: TuiEventHandlers = {
      onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
      onStatus: () => {}, onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
    };
    await live.start(events);
    expect(createRetryingModelProvider).toHaveBeenCalled();
    expect(vi.mocked(createRetryingModelProvider).mock.calls[0]![1]).toMatchObject({ resendGatewayErrorStatus: true });
  }, 45_000);
});
