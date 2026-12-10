import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, RuntimeContextManager, ToolRegistry, defineTool } from "./index.js";
import { createMetacognitionFromProvider } from "./metacognition-port.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

describe("runtime metacognition native cancellation", () => {
  it("refuses an already canceled review without calling its confidence provider", async () => {
    const controller = new AbortController();
    const failure = new Error("Canceled before review");
    controller.abort(failure);
    let calls = 0;
    const manager = new RuntimeContextManager({ windowMax: 100_000,
      metacognition: { id: "fixture", assessConfidence: async () => { calls++; return { confidence: 1, rationale: "Unused" }; } } });
    await expect(manager.reviewTurn({ turn: 1, signal: controller.signal,
      anchor: { systemPrompt: "Inspect", goal: "Inspect", constraints: [] }, messages: [], estTokens: 0,
      recallCoverage: 0, rotSignals: [], repeatCount: 0, turnsSinceCoreProgress: 0, sandboxId: "fixture" })).rejects.toBe(failure);
    expect(calls).toBe(0);
  });

  it("passes the run signal through review into native fetch and stops on its original abort", async () => {
    const controller = new AbortController();
    const failure = new Error("Member deadline expired"); failure.name = "AbortError";
    let monitorStarted!: () => void;
    const started = new Promise<void>((resolve) => { monitorStarted = resolve; });
    let releaseMonitor!: () => void;
    let monitorSignal: AbortSignal | undefined;
    let nativeAbort = false;
    let toolCalls = 0;
    const bodies: Array<Record<string, unknown>> = [];
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: { client_email: "fixture@example.invalid", private_key: "unused" },
      project: "fixture", location: "global", model: "gemini-3.5-flash", reasoningEffort: "medium",
      tokenSource: async () => "fixture-token",
      fetch: async (url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(body);
        if (JSON.stringify(body["systemInstruction"]).includes("Monitor fixture confidence")) {
          monitorSignal = init?.signal ?? undefined;
          monitorStarted();
          return new Promise<Response>((resolve, reject) => {
            releaseMonitor = () => resolve(Response.json({ candidates: [{ content: { parts: [{ text: '{"confidence":0.8,"rationale":"Observed evidence"}' }] } }] }));
            const abort = () => { nativeAbort = true; reject(monitorSignal?.reason); };
            if (monitorSignal?.aborted) abort();
            else monitorSignal?.addEventListener("abort", abort, { once: true });
          });
        }
        const response = { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "inspect_fixture", args: {} } }] }, finishReason: "STOP" }] };
        return String(url).includes(":streamGenerateContent")
          ? new Response(`data: ${JSON.stringify(response)}\n\n`, { headers: { "content-type": "text/event-stream" } })
          : Response.json(response);
      },
    });
    const monitor = createMetacognitionFromProvider(provider, {
      id: "fixture-monitor", name: "Monitor", model: provider.id, instructions: "Monitor fixture confidence without changing its criteria.",
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({ name: "inspect_fixture", description: "Read fixture evidence", inputSchema: { type: "object", properties: {} },
        execute: async () => { toolCalls++; return { observed: "fixture-source" }; } })),
      contextManager: new RuntimeContextManager({ windowMax: 100_000, metacognition: monitor }),
    });
    const pending = runtime.run({ id: "member", name: "Member", model: provider.id, instructions: "Inspect the source before answering.",
      tools: ["inspect_fixture"], sandbox: { mode: "none" } }, { input: "Inspect the fixture", signal: controller.signal });
    const rejected = expect(pending).rejects.toBe(failure);
    await started;
    controller.abort(failure);
    // Let an unmodified implementation finish its unbound call so a failing test
    // never leaves a provider promise running in the background.
    releaseMonitor();
    await rejected;
    // The monitor call carries its own time-boxed signal linked to the run: the run's abort
    // reaches native fetch with the run's ORIGINAL reason.
    expect(monitorSignal?.aborted).toBe(true);
    expect(monitorSignal?.reason).toBe(failure);
    expect(nativeAbort).toBe(true);
    // The monitor is consulted on trouble only: the member's second identical call is the first
    // turn that looks like fixation, so two tool turns precede the monitor request.
    expect(toolCalls).toBe(2);
    expect(bodies).toHaveLength(3);
    expect(bodies[2]?.["generationConfig"]).toMatchObject({ thinkingConfig: { thinkingLevel: "MEDIUM" } });
    expect(JSON.stringify(bodies[2])).toContain("Return ONLY a JSON object with these exact fields");
  });
});
