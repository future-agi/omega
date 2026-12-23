import { afterEach, describe, expect, it, vi } from "vitest";
import { createCanonicalAgentController, createRetryingModelProvider, type ModelProvider, type Sandbox } from "@omega/core";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";
import { codeWorkerProviderFromArgs } from "./code-worker-provider-setup.js";

vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return { ...core,
    createCanonicalAgentController: vi.fn(core.createCanonicalAgentController),
    createRetryingModelProvider: vi.fn(core.createRetryingModelProvider) };
});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("benchmark code-worker transient retry budget", () => {
  it.each([[], ["--minimal"], ["--minimal", "--model-retries", "2"], ["--minimal", "--no-model-retry"]].map((args) => ({ args })))(
    "records the executed transport policy in the ordinary controller receipt ($args)", async ({ args }) => {
      vi.mocked(createCanonicalAgentController).mockClear();
      vi.mocked(createRetryingModelProvider).mockClear();
      const provider: ModelProvider = { id: "identity-fixture", supports: ["text"],
        async generate() { return { content: "Complete." }; } };
      await runCodeWorkerChatRuntime({ args, task: "Return an answer.", sandboxRoot: "/workspace", provider,
        agent: { id: "worker", name: "Worker", instructions: "Answer.", model: provider.id, tools: [] } });
      const controller = vi.mocked(createCanonicalAgentController).mock.results[0]!.value;
      const policy = controller.receipt.identity.transportPolicy;
      expect(policy.totalRetryBudgetMs).toBe(600_000);
      expect(policy.maxRetries).toBe(args.includes("--no-model-retry") ? 0
        : args.includes("--model-retries") ? 2 : Number.MAX_SAFE_INTEGER);
      if (!args.includes("--no-model-retry")) {
        expect(vi.mocked(createRetryingModelProvider).mock.calls[0]![1]).toMatchObject(policy);
      } else {
        expect(createRetryingModelProvider).not.toHaveBeenCalled();
      }
    });
  it.each([[502, 1], [429, 2], [429, 56]])("recovers from %i x %i mid-run without replaying completed tools", async (status, failures) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const writes: string[] = [];
    const sandbox: Sandbox = {
      mode: "local",
      async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
      async readFile() { return ""; },
      async writeFile(path) { writes.push(path); },
      async listFiles() { return []; }
    };
    let turn = 0;
    let refused = 0;
    // Exercise the real provider's ModelProviderHttpError, not a synthetic replaySafe marker.
    const provider = await codeWorkerProviderFromArgs(["--model", "gpt-4o-mini"], {
      env: { OPENAI_API_KEY: "deterministic-test-key" },
      fetch: async () => {
        if (turn === 3 && refused++ < failures) {
          expect(writes).toHaveLength(3);
          return new Response("Temporary refusal", { status, headers: { "retry-after": "1" } });
        }
        const message = turn++ < 3
          ? { role: "assistant", content: "Record a step.", tool_calls: [{ id: `step-${turn}`, type: "function",
              function: { name: "terminal.write_file", arguments: JSON.stringify({ path: `step-${turn}.txt`, content: "recorded" }) } }] }
          : { role: "assistant", content: "Complete." };
        const delta = { ...message, ...("tool_calls" in message
          ? { tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) } : {}) };
        return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "tool_calls" in message ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } });
      }
    });
    const pending = runCodeWorkerChatRuntime({ args: ["--minimal"], task: "Record three steps.",
      sandboxRoot: "/workspace", provider,
      agent: { id: "omega-code-worker", name: "Worker", instructions: "Complete the task.", model: provider.id, tools: ["terminal.write_file"] },
      sandboxFactory: () => sandbox, sandboxKind: "local" });
    const outcome = pending.then((result) => ({ result }), (error: unknown) => ({ error }));
    await vi.runAllTimersAsync();
    const settled = await outcome;
    if (!("result" in settled)) throw settled.error;
    expect(settled.result.output.content).toBe("Complete.");
    expect(settled.result.traceEvents.filter((e) => e.kind === "model.responded")).toHaveLength(4);
    expect(writes).toHaveLength(3);
    expect(new Set(writes).size).toBe(3);
    expect(settled.result.traceEvents.filter((e) => e.kind === "run.started")).toHaveLength(1);
    expect(settled.result.traceEvents.filter((e) => e.kind === "model.retry")).toHaveLength(failures);
  });
});
