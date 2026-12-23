// Omega's own model clients turn on the connection-class backoff (connectionBackoff) where they turn on the
// gateway-status resend grant; the core default is off.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel, createRetryingModelProvider, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { createCliModelProvider } from "./cli-model-providers.js";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";
import { coreRouteProvider } from "./run-spec-file.js";
import { createLiveTuiController } from "./chat/tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./chat/tui/types.js";
import { useOwnOmegaHome } from "./chat/own-omega-home.test-helper.js";

useOwnOmegaHome();

vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return { ...core,
    createRetryingModelProvider: vi.fn(core.createRetryingModelProvider),
    createProviderFromModel: vi.fn(core.createProviderFromModel) };
});

beforeEach(() => { vi.mocked(createRetryingModelProvider).mockClear(); vi.mocked(createProviderFromModel).mockClear(); });

describe("cli connection-class backoff at Omega's own client sites", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    if (controller !== undefined) { await (controller.shutdown?.() ?? Promise.resolve(controller.stop())); controller = undefined; }
    if (ws !== undefined) { await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); ws = undefined; }
  });

  it("a cli vendor provider asks for the connection-class backoff when model retry is on", () => {
    createCliModelProvider("openai", ["--model", "gpt-4o-mini"], { OPENAI_API_KEY: "test-key" });
    expect(createProviderFromModel).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createProviderFromModel).mock.calls[0]![1]!.retry).toMatchObject({ connectionBackoff: {}, resendGatewayErrorStatus: true });
  });

  it("the run provider asks for the connection-class backoff when model retry is on", () => {
    coreRouteProvider("openai", "gpt-4o-mini", { OPENAI_API_KEY: "test-key" });
    expect(createProviderFromModel).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createProviderFromModel).mock.calls[0]![1]!.retry).toMatchObject({ connectionBackoff: {}, resendGatewayErrorStatus: true });
  });

  it("the run provider is built with retry disabled when model retry is off", () => {
    coreRouteProvider("openai", "gpt-4o-mini", { OPENAI_API_KEY: "test-key", OMEGA_MODEL_RETRY: "off" });
    expect(vi.mocked(createProviderFromModel).mock.calls[0]![1]!.retry).toBe(false);
  });

  it("the code worker asks for the connection-class backoff when model retry is on", async () => {
    const provider: ModelProvider = { id: "identity-fixture", supports: ["text"], async generate() { return { content: "Complete." }; } };
    await runCodeWorkerChatRuntime({ args: ["--minimal"], task: "Return an answer.", sandboxRoot: "/workspace", provider,
      agent: { id: "worker", name: "Worker", instructions: "Answer.", model: provider.id, tools: [] } });
    expect(createRetryingModelProvider).toHaveBeenCalled();
    expect(vi.mocked(createRetryingModelProvider).mock.calls[0]![1]).toMatchObject({ connectionBackoff: {}, resendGatewayErrorStatus: true });
  });

  /** Starts the full-screen chat's controller on a provider that answers. */
  async function startLiveChat(env?: NodeJS.ProcessEnv, flags: readonly string[] = []): Promise<void> {
    ws = await mkdtemp(path.join(tmpdir(), "omega-backoff-"));
    const provider: ModelProvider = { id: "fixture", supports: ["text"], async generate() { return { content: "ok" }; } };
    const live = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws, ...(env !== undefined ? { env } : {}) },
      args: ["--model", "fixture", "--no-society-auto", ...flags],
      workspaceRoot: ws
    });
    controller = live;
    const events: TuiEventHandlers = {
      onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
      onStatus: () => {}, onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
    };
    await live.start(events);
  }

  it("the live chat provider asks for the connection-class backoff", async () => {
    await startLiveChat();
    expect(createRetryingModelProvider).toHaveBeenCalled();
    expect(vi.mocked(createRetryingModelProvider).mock.calls[0]![1]).toMatchObject({ connectionBackoff: {}, resendGatewayErrorStatus: true });
  }, 45_000);

  it("the live chat provider has no retry when model retry is off", async () => {
    await startLiveChat({ ...process.env, OMEGA_MODEL_RETRY: "off" });
    // The layer stays, so its errors are final to the runtime's own retry, but it sends nothing again.
    expect(createRetryingModelProvider).toHaveBeenCalled();
    for (const call of vi.mocked(createRetryingModelProvider).mock.calls) expect(call[1]).toMatchObject({ maxRetries: 0 });
  }, 45_000);

  it("model retry switched off wins over a retry count in the live chat", async () => {
    await startLiveChat({ ...process.env, OMEGA_MODEL_RETRY: "off" }, ["--max-retries", "3"]);
    expect(createRetryingModelProvider).toHaveBeenCalled();
    for (const call of vi.mocked(createRetryingModelProvider).mock.calls) expect(call[1]).toMatchObject({ maxRetries: 0 });
  }, 45_000);

  it("the live chat provider takes the retry count when model retry is on", async () => {
    await startLiveChat({ ...process.env, OMEGA_MODEL_RETRY: "on" }, ["--max-retries", "3"]);
    expect(createRetryingModelProvider).toHaveBeenCalled();
    expect(vi.mocked(createRetryingModelProvider).mock.calls[0]![1]).toMatchObject({ maxRetries: 3 });
  }, 45_000);
});
