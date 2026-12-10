// Omega's own model clients turn on the gateway-status resend grant (resendGatewayErrorStatus); the core default is off.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createRetryingModelProvider, type ModelProvider } from "@omega/core";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";

vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return { ...core, createRetryingModelProvider: vi.fn(core.createRetryingModelProvider) };
});

beforeEach(() => { vi.mocked(createRetryingModelProvider).mockClear(); });

async function run(args: string[]): Promise<void> {
  const provider: ModelProvider = { id: "identity-fixture", supports: ["text"], async generate() { return { content: "Complete." }; } };
  await runCodeWorkerChatRuntime({ args, task: "Return an answer.", sandboxRoot: "/workspace", provider,
    agent: { id: "worker", name: "Worker", instructions: "Answer.", model: provider.id, tools: [] } });
}

describe("code worker gateway-status resend grant", () => {
  it("the code worker asks for the gateway-status resend grant when model retry is on", async () => {
    await run(["--minimal"]);
    expect(createRetryingModelProvider).toHaveBeenCalled();
    expect(vi.mocked(createRetryingModelProvider).mock.calls[0]![1]).toMatchObject({ resendGatewayErrorStatus: true });
  });

  it("the code worker adds no retry wrapper with the no-model-retry flag", async () => {
    await run(["--minimal", "--no-model-retry"]);
    expect(createRetryingModelProvider).not.toHaveBeenCalled();
  });
});
