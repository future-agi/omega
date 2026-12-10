// Omega's own model clients turn on the stream-cut resend grant (resendStreamCutBeforeOutput); the core default is off.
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

describe("code worker stream-cut resend grant", () => {
  it("the code worker asks for the stream-cut resend grant when model retry is on", async () => {
    await run(["--minimal"]);
    expect(createRetryingModelProvider).toHaveBeenCalled();
    expect(vi.mocked(createRetryingModelProvider).mock.calls[0]![1]).toMatchObject({ resendStreamCutBeforeOutput: true });
  });

  it("the code worker adds no retry wrapper with the no-model-retry flag", async () => {
    await run(["--minimal", "--no-model-retry"]);
    expect(createRetryingModelProvider).not.toHaveBeenCalled();
  });
});
