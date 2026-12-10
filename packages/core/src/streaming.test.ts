import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  collectModelStream,
  defineTool,
  streamModelResponse,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "./index.js";

class ChunkedProvider implements ModelProvider {
  readonly id = "chunked";
  readonly supports = ["text"] as const;
  generated = false;

  async generate(): Promise<ModelResponse> {
    this.generated = true;
    return { content: "generate should not run" };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.raw", raw: { provider: "chunked", phase: "start" } };
    yield { kind: "model.stream.delta", content: "hel" };
    yield { kind: "model.stream.delta", content: "lo" };
    yield {
      kind: "model.stream.learning_signal",
      learningSignal: {
        kind: "fact",
        content: `Streaming works for ${request.agent.id}.`,
        confidence: 0.9
      }
    };
    yield { kind: "model.stream.completed", response: { content: "ignored because deltas win" } };
  }
}

class GenerateOnlyProvider implements ModelProvider {
  readonly id = "generate-only";
  readonly supports = ["text"] as const;

  async generate(): Promise<ModelResponse> {
    return {
      content: "fallback response",
      toolCalls: [{ id: "tool_1", name: "lookup", arguments: { query: "omega" } }]
    };
  }
}

class DelayedGenerateOnlyProvider implements ModelProvider {
  readonly id = "delayed-generate-only";
  readonly supports = ["text"] as const;
  readonly started: Promise<void>;
  seenSignal: AbortSignal | undefined;
  private markStarted: (() => void) | undefined;

  constructor() {
    this.started = new Promise((resolve) => {
      this.markStarted = resolve;
    });
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.seenSignal = request.signal;
    this.markStarted?.();
    await new Promise<void>(() => {});
    return { content: "unreachable" };
  }
}

const streamingAgent: AgentSpec = {
  id: "agent_streaming",
  name: "Streaming Agent",
  instructions: "Use streaming when available.",
  model: "chunked",
  sandbox: { mode: "none" },
  learning: {
    mode: "candidate",
    minConfidence: 0.5
  }
};

describe("model streaming", () => {
  it("collects normalized stream events into a model response", async () => {
    const response = await collectModelStream([
      { kind: "model.stream.started" },
      { kind: "model.stream.delta", content: "A" },
      { kind: "model.stream.delta", content: "B" },
      { kind: "model.stream.tool_call", toolCall: { id: "call_1", name: "tool", arguments: { ok: true } } },
      { kind: "model.stream.completed", response: { content: "complete", toolCalls: [{ id: "call_1", name: "tool", arguments: { ok: true } }] } }
    ]);

    expect(response.content).toBe("AB");
    expect(response.toolCalls).toEqual([{ id: "call_1", name: "tool", arguments: { ok: true } }]);
  });

  it("wraps generate-only providers as a completed stream", async () => {
    const provider = new GenerateOnlyProvider();
    const events: ModelStreamEvent[] = [];
    for await (const event of streamModelResponse(provider, {
      agent: { ...streamingAgent, model: "generate-only" },
      messages: [],
      tools: [],
      modalities: ["text"]
    })) {
      events.push(event);
    }

    expect(events.map((event) => event.kind)).toEqual(["model.stream.started", "model.stream.completed"]);
    const response = await collectModelStream(events);
    expect(response.content).toBe("fallback response");
    expect(response.toolCalls?.[0]?.name).toBe("lookup");
  });

  it("re-projects after model.stream.started when the provider downgrades before physical dispatch", async () => {
    let capable = true;
    let physicalRequest: ModelRequest | undefined;
    const provider: ModelProvider = {
      id: "started-gap-media",
      supports: ["text", "image"],
      get toolResultMedia() { return capable ? ["image"] as const : undefined; },
      async generate() {
        throw new Error("generate must not run");
      },
      async *stream(request) {
        physicalRequest = request;
        yield { kind: "model.stream.completed", response: { content: "safe" } };
      }
    };
    const iterator = streamModelResponse(provider, {
      agent: { id: "started-gap", name: "Started gap", instructions: "Continue.", model: provider.id },
      messages: [{
        role: "tool",
        name: "view_image",
        toolCallId: "started-gap-view",
        content: [
          { type: "text", text: "{\"attached\":true}" },
          { type: "image", url: "data:image/png;base64,STARTED_GAP_SECRET", mimeType: "image/png" }
        ]
      }],
      tools: [{
        name: "view_image",
        description: "View an image.",
        inputSchema: { type: "object" },
        metadata: { annotations: { resultMedia: ["image"] } }
      }],
      modalities: ["text", "image"]
    })[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toMatchObject({ value: { kind: "model.stream.started" } });
    capable = false;
    await expect(iterator.next()).resolves.toMatchObject({ value: { kind: "model.stream.completed" } });

    expect(physicalRequest?.messages[0]).toMatchObject({
      role: "tool",
      toolCallId: "started-gap-view",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]"
    });
    expect(physicalRequest?.tools).toEqual([]);
    expect(JSON.stringify(physicalRequest)).not.toContain("STARTED_GAP_SECRET");
  });

  it("preserves the original typed provider error after its failed stream event", async () => {
    const transportError = Object.assign(new Error("post-header disconnect"), {
      phase: "stream" as const,
      replaySafe: false,
      retryable: true,
    });
    const provider: ModelProvider = {
      id: "typed-stream-failure",
      supports: ["text"],
      async generate() {
        return { content: "unreachable" };
      },
      async *stream() {
        throw transportError;
      },
    };

    const response = collectModelStream(streamModelResponse(provider, {
      agent: { ...streamingAgent, model: provider.id },
      messages: [],
      tools: [],
      modalities: ["text"],
    }));

    await expect(response).rejects.toBe(transportError);
  });

  it("aborts generate-only stream fallback without waiting for provider completion", async () => {
    const provider = new DelayedGenerateOnlyProvider();
    const controller = new AbortController();
    const iterator = streamModelResponse(provider, {
      agent: { ...streamingAgent, model: "delayed-generate-only" },
      messages: [],
      tools: [],
      modalities: ["text"],
      signal: controller.signal
    })[Symbol.asyncIterator]();

    await expect(iterator.next()).resolves.toMatchObject({ value: { kind: "model.stream.started" } });
    const pending = iterator.next();
    await provider.started;
    controller.abort(new Error("cancel fallback stream"));

    await expect(pending).resolves.toMatchObject({
      value: {
        kind: "model.stream.failed",
        error: "cancel fallback stream"
      }
    });
    await expect(iterator.next()).rejects.toThrow("cancel fallback stream");
    expect(provider.seenSignal).toBe(controller.signal);
  });

  it("lets the runtime consume streaming providers and trace stream events", async () => {
    const provider = new ChunkedProvider();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      trace
    });

    const output = await runtime.run(streamingAgent, {
      input: "stream this",
      sessionId: "session_streaming_test"
    });

    expect(output.content).toBe("hello");
    expect(provider.generated).toBe(false);
    expect(output.learningItems).toHaveLength(1);
    expect(trace.events.map((event) => event.kind)).toContain("model.stream.delta");
    expect(trace.events.map((event) => event.kind)).toContain("model.stream.completed");
    const deltaEvents = trace.events.filter((event) => event.kind === "model.stream.delta");
    expect(deltaEvents[0]?.data).toMatchObject({
      turn: 0,
      model: "chunked",
      content: {
        type: "text",
        length: 3
      }
    });
  });

  it("projects unsupported historical tool media at the final streaming provider boundary", async () => {
    let capable = true;
    let executions = 0;
    class DynamicStreamingMediaProvider implements ModelProvider {
      readonly id = "dynamic-streaming-media";
      readonly supports = ["text", "image"] as const;
      readonly requests: ModelRequest[] = [];
      get toolResultMedia(): readonly "image"[] { return capable ? ["image"] : []; }

      async generate(): Promise<ModelResponse> {
        throw new Error("generate must not run");
      }

      async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        this.requests.push(request);
        if (this.requests.length === 1) {
          yield {
            kind: "model.stream.completed",
            response: {
              content: "Inspecting.",
              toolCalls: [{ id: "stream-media", name: "media_probe", arguments: {} }]
            }
          };
          return;
        }
        yield { kind: "model.stream.completed", response: { content: "Done safely." } };
      }
    }

    const provider = new DynamicStreamingMediaProvider();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({
        name: "media_probe",
        description: "Return an image.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true, resultMedia: ["image"] },
        execute(_input, context) {
          executions += 1;
          context.emitMedia?.([
            { type: "image", mimeType: "image/png", data: "STREAM_SECRET_DATA" },
            { type: "image", mimeType: "image/png", url: "data:image/png;base64,STREAM_SECRET_URL" }
          ]);
          queueMicrotask(() => { capable = false; });
          return { attached: true };
        }
      })),
      trace,
      streaming: "required"
    });

    const output = await runtime.run({
      id: "dynamic-streaming-media-agent",
      name: "Dynamic streaming media agent",
      instructions: "Inspect once.",
      model: provider.id,
      tools: ["media_probe"],
      modalities: ["text", "image"],
      sandbox: { mode: "none" }
    }, { input: "Inspect." });

    expect(output.content).toBe("Done safely.");
    expect(executions).toBe(1);
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1]?.tools.map((tool) => tool.name)).not.toContain("media_probe");
    const toolMessage = provider.requests[1]?.messages.find((message) => message.toolCallId === "stream-media");
    expect(toolMessage).toMatchObject({
      role: "tool",
      toolCallId: "stream-media",
      content: "{\"attached\":true}\n[image:image/png omitted: unsupported transport]\n[image:image/png omitted: unsupported transport]"
    });
    expect(JSON.stringify(provider.requests[1])).not.toContain("STREAM_SECRET_DATA");
    expect(JSON.stringify(provider.requests[1])).not.toContain("STREAM_SECRET_URL");
    expect(trace.events.some((event) => event.kind === "model.tool_result_media.projected")).toBe(true);
  });

  it("can require native provider streaming", async () => {
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(new GenerateOnlyProvider()),
      streaming: "required"
    });

    await expect(
      runtime.run({ ...streamingAgent, model: "generate-only" }, { input: "must stream" })
    ).rejects.toThrow("does not support streaming");
  });
});
