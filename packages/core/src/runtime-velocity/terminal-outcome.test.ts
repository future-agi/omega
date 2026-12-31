import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "../models.js";
import {
  classifyTerminalOutcome,
  OmegaRuntime,
  type OmegaRuntimeRunOptions,
  readTerminalOutcome,
} from "../runtime.js";
import { ToolRegistry } from "../tools.js";
import { InMemoryTraceSink } from "../tracing.js";
import type { ModelProvider, ModelResponse, ToolDefinition } from "../types.js";
import { hasVisibleOutput } from "./output-shaping.js";

describe("classifyTerminalOutcome", () => {
  it.each([
    [{ hasOutput: true }, "completed_with_output"],
    [{ hasOutput: false }, "empty_reply"],
    [{ hasOutput: false, declined: true }, "refusal"],
    [{ hasOutput: true, declined: true }, "refusal"],
    [{ hasOutput: true, stopReason: "turn_limit" }, "budget_exhausted"],
    [{ hasOutput: true, stopReason: "model_call_limit" }, "budget_exhausted"],
    [{ hasOutput: true, stopReason: "deadline" }, "budget_exhausted"],
    [{ hasOutput: false, stopReason: "deadline", hasArtifacts: true }, "timeout_with_artifacts"],
    [{ hasOutput: true, haltedByToolError: true }, "tool_error_halted"],
    [{ hasOutput: false, stopReason: "middleware_end" }, "empty_reply"],
    [{ hasOutput: true, truncated: true }, "output_truncated"],
    [{ hasOutput: false, truncated: true }, "output_truncated"],
    [{ hasOutput: true, truncated: true, declined: true }, "refusal"],
    [{ hasOutput: true, truncated: true, stopReason: "turn_limit" }, "budget_exhausted"],
  ] as const)("%j is %s", (input, outcome) => {
    expect(classifyTerminalOutcome(input)).toBe(outcome);
  });

  it("does not take blank text for output, and takes media for it", () => {
    expect(hasVisibleOutput(" \n")).toBe(false);
    expect(hasVisibleOutput([{ type: "text", text: " " }])).toBe(false);
    expect(hasVisibleOutput([{ type: "image" }])).toBe(true);
  });

  it("reads back only its own words", () => {
    expect(readTerminalOutcome("refusal")).toBe("refusal");
    expect(readTerminalOutcome("aborted")).toBe("aborted");
    expect(readTerminalOutcome("output_truncated")).toBe("output_truncated");
    expect(readTerminalOutcome("done")).toBeUndefined();
  });
});

describe("a run says how it ended", () => {
  const agent = { id: "a", name: "A", instructions: "Answer.", model: "m" };
  const runWith = async (
    generate: ModelProvider["generate"],
    options: OmegaRuntimeRunOptions = {},
    tool?: ToolDefinition["execute"],
  ) => {
    const trace = new InMemoryTraceSink();
    const model: ModelProvider = { id: "m", supports: ["text"], generate };
    const tools = new ToolRegistry();
    if (tool !== undefined)
      tools.register({
        name: "work",
        description: "Work.",
        inputSchema: { type: "object" },
        execute: tool,
      } as ToolDefinition);
    const providers = new ProviderRegistry().register(model);
    const runtime = new OmegaRuntime({ trace, providers, tools, modelRetry: false });
    const output = await runtime
      .run(tool === undefined ? agent : { ...agent, tools: ["work"] }, { input: "Hello" }, options)
      .catch((error: unknown) => error);
    const ends = trace.events.filter(
      ({ kind }) => kind === "run.finished" || kind === "run.failed",
    );
    expect(ends).toHaveLength(1);
    return { output, end: ends[0] };
  };
  const run = (reply: ModelResponse, options?: OmegaRuntimeRunOptions) =>
    runWith(async () => reply, options);

  it("an answer", async () => {
    const { output, end } = await run({ content: "Hi." });
    expect(output).toMatchObject({ metadata: { terminalOutcome: "completed_with_output" } });
    expect(end?.data).not.toHaveProperty("terminalOutcome");
  });

  it("a decline without a word", async () => {
    const decline = { kind: "classifier_refusal", providerReason: "refusal" } as const;
    const { output, end } = await run({ content: "", decline });
    expect(output).toMatchObject({ content: "", metadata: { terminalOutcome: "refusal" } });
    expect(end?.data).toMatchObject({ terminalOutcome: "refusal" });
  });

  it("an empty reply, which never passes for a finished run", async () => {
    const { output, end } = await run({ content: "", usage: { outputTokens: 0 } });
    expect(output).toBeInstanceOf(Error);
    expect(end).toMatchObject({ kind: "run.failed", data: { terminalOutcome: "empty_reply" } });
  });

  describe("a reply that was cut", () => {
    it.each([
      ["max_tokens", { continueOnOutputTruncation: false }],
      ["length", { continueOnOutputTruncation: false }],
      ["max_output_tokens", {}],
    ] as const)("by the provider's %s, with %j", async (finishReason, options) => {
      const reply = { content: "The first half of", raw: { finishReason } };
      const { output, end } = await run(reply, options);
      expect(output).toMatchObject({
        content: "The first half of",
        metadata: { terminalOutcome: "output_truncated", outputTruncated: true },
      });
      expect(end).toMatchObject({
        kind: "run.finished",
        data: { terminalOutcome: "output_truncated" },
      });
    });

    it("by the run's own byte limit", async () => {
      const { output } = await run({ content: "x".repeat(4_000) }, { outputTruncation: 1_024 });
      expect(output).toMatchObject({ metadata: { terminalOutcome: "output_truncated" } });
    });

    it("by the context window, when the run keeps the partial text", async () => {
      const truncation = { kind: "context_window", providerReason: "window" } as const;
      const { output, end } = await run(
        { content: "The first half of", truncation },
        { onContextWindowExceeded: "continue" },
      );
      expect(output).toMatchObject({ metadata: { terminalOutcome: "output_truncated" } });
      expect(end?.data).toMatchObject({ terminalOutcome: "output_truncated" });
      const failed = await run({ content: "The first half of", truncation });
      expect(failed.end).toMatchObject({
        kind: "run.failed",
        data: { terminalOutcome: "output_truncated" },
      });
    });

    it("when the run fails on it", async () => {
      const reply = { content: "The first half of", raw: { finishReason: "length" } };
      const { output, end } = await run(reply, { failOnOutputTruncation: true });
      expect(output).toMatchObject({ reason: "output_truncated" });
      expect(end).toMatchObject({
        kind: "run.failed",
        data: { terminalOutcome: "output_truncated" },
      });
    });
  });

  describe("an aborted run", () => {
    const untilAborted = (signal: AbortSignal | undefined) =>
      new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("socket closed")), { once: true });
      });
    const aborted = { kind: "run.failed", data: { terminalOutcome: "aborted" } };

    it.each([
      ["no reason", undefined],
      ["text for a reason", "stop now"],
      ["an error for a reason", new TypeError("the host shuts down")],
    ])("during the model call, with %s", async (_name, reason) => {
      const stop = new AbortController();
      const { output, end } = await runWith(
        async ({ signal }) => {
          setTimeout(() => stop.abort(reason), 5);
          return untilAborted(signal);
        },
        { signal: stop.signal },
      );
      expect(output).toBeInstanceOf(Error);
      expect(end).toMatchObject(aborted);
    });

    it("before its first model call", async () => {
      const { end } = await runWith(async () => ({ content: "Hi." }), {
        signal: AbortSignal.abort(),
      });
      expect(end).toMatchObject(aborted);
    });

    it("while a tool runs", async () => {
      const stop = new AbortController();
      const { output, end } = await runWith(
        async () => ({ content: "", toolCalls: [{ id: "1", name: "work", arguments: {} }] }),
        { signal: stop.signal },
        async () => {
          stop.abort();
          return "done";
        },
      );
      expect(output).toBeInstanceOf(Error);
      expect(end).toMatchObject(aborted);
    });

    it("by an abort error of the provider's own", async () => {
      const { end } = await runWith(() => Promise.reject(new DOMException("gone", "AbortError")));
      expect(end).toMatchObject(aborted);
    });

    it("is not what an ordinary failure is called", async () => {
      const { signal } = new AbortController();
      const failed = await runWith(() => Promise.reject(new Error("offline")), { signal });
      expect(failed.end?.kind).toBe("run.failed");
      expect(failed.end?.data).not.toHaveProperty("terminalOutcome");
    });
  });
});
