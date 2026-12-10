import { afterEach, describe, expect, it, vi } from "vitest";
import { streamModelResponse } from "../streaming.js";
import type { ContentPart, ModelRequest, ModelStreamEvent, ToolCall } from "../types.js";
import { functionModel, scriptedModel } from "./scripted-model.js";

const request = (text = "go", signal?: AbortSignal): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "", model: "m" },
  messages: [{ role: "user", content: text }],
  tools: [],
  modalities: ["text"],
  ...(signal !== undefined ? { signal } : {})
});

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("scripted providers streamDelayMs", () => {
  it("waits streamDelayMs before each word delta on scriptedModel and functionModel", async () => {
    vi.useFakeTimers();
    let elapsed = 0;
    const advance = async (ms: number): Promise<void> => {
      elapsed += ms;
      await vi.advanceTimersByTimeAsync(ms);
      await flushMicrotasks();
    };

    const scripted = scriptedModel({ stream: true, streamDelayMs: 50, turns: ["one two three"] });
    const arrived: Array<{ readonly event: ModelStreamEvent; readonly at: number }> = [];
    const done = (async () => {
      for await (const event of scripted.stream!(request())) {
        arrived.push({ event, at: elapsed });
      }
    })();

    await flushMicrotasks();
    expect(arrived).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);

    await advance(49);
    expect(arrived).toEqual([]);

    await advance(1);
    expect(arrived).toHaveLength(1);
    expect(arrived[0]).toEqual({ event: { kind: "model.stream.delta", content: "one " }, at: 50 });

    await advance(49);
    expect(arrived).toHaveLength(1);

    await advance(1);
    expect(arrived).toHaveLength(2);
    expect(arrived[1]).toEqual({ event: { kind: "model.stream.delta", content: "two " }, at: 100 });

    await advance(49);
    expect(arrived).toHaveLength(2);

    await advance(1);
    await done;
    expect(arrived).toEqual([
      { event: { kind: "model.stream.delta", content: "one " }, at: 50 },
      { event: { kind: "model.stream.delta", content: "two " }, at: 100 },
      { event: { kind: "model.stream.delta", content: "three" }, at: 150 },
      { event: { kind: "model.stream.completed", response: { content: "one two three" } }, at: 150 }
    ]);
    expect(vi.getTimerCount()).toBe(0);

    elapsed = 0;
    const fnModel = functionModel({ stream: true, streamDelayMs: 50, respond: () => "alpha beta" });
    const fnArrived: Array<{ readonly event: ModelStreamEvent; readonly at: number }> = [];
    const fnDone = (async () => {
      for await (const event of fnModel.stream!(request())) {
        fnArrived.push({ event, at: elapsed });
      }
    })();

    await flushMicrotasks();
    await advance(49);
    expect(fnArrived).toEqual([]);

    await advance(1);
    expect(fnArrived).toEqual([{ event: { kind: "model.stream.delta", content: "alpha " }, at: 50 }]);

    await advance(49);
    expect(fnArrived).toHaveLength(1);

    await advance(1);
    await fnDone;
    expect(fnArrived).toEqual([
      { event: { kind: "model.stream.delta", content: "alpha " }, at: 50 },
      { event: { kind: "model.stream.delta", content: "beta" }, at: 100 },
      { event: { kind: "model.stream.completed", response: { content: "alpha beta" } }, at: 100 }
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("paces structured content part deltas and does not delay tool calls or completed events", async () => {
    vi.useFakeTimers();
    let elapsed = 0;
    const advance = async (ms: number): Promise<void> => {
      elapsed += ms;
      await vi.advanceTimersByTimeAsync(ms);
      await flushMicrotasks();
    };

    const call1: ToolCall = { id: "c1", name: "add", arguments: { a: 1, b: 2 } };
    const call2: ToolCall = { id: "c2", name: "add", arguments: { a: 3, b: 4 } };
    const mixed = scriptedModel({
      stream: true,
      streamDelayMs: 50,
      turns: [{ content: "Calling tool", toolCalls: [call1, call2] }]
    });
    const arrived: Array<{ readonly event: ModelStreamEvent; readonly at: number }> = [];
    const done = (async () => {
      for await (const event of mixed.stream!(request())) {
        arrived.push({ event, at: elapsed });
      }
    })();

    await flushMicrotasks();
    await advance(50);
    expect(arrived).toEqual([{ event: { kind: "model.stream.delta", content: "Calling " }, at: 50 }]);

    await advance(50);
    await done;
    expect(arrived).toEqual([
      { event: { kind: "model.stream.delta", content: "Calling " }, at: 50 },
      { event: { kind: "model.stream.delta", content: "tool" }, at: 100 },
      { event: { kind: "model.stream.tool_call", toolCall: call1 }, at: 100 },
      { event: { kind: "model.stream.tool_call", toolCall: call2 }, at: 100 },
      { event: { kind: "model.stream.completed", response: { content: "Calling tool", toolCalls: [call1, call2] } }, at: 100 }
    ]);
    expect(vi.getTimerCount()).toBe(0);

    elapsed = 0;
    const parts: ContentPart[] = [{ type: "text", text: "Structured reply" }];
    const partModel = scriptedModel({ stream: true, streamDelayMs: 50, turns: [{ content: parts }] });
    const partEvents: Array<{ readonly event: ModelStreamEvent; readonly at: number }> = [];
    const partDone = (async () => {
      for await (const event of partModel.stream!(request())) {
        partEvents.push({ event, at: elapsed });
      }
    })();

    await flushMicrotasks();
    await advance(49);
    expect(partEvents).toEqual([]);

    await advance(1);
    await partDone;
    expect(partEvents).toEqual([
      { event: { kind: "model.stream.delta", content: parts }, at: 50 },
      { event: { kind: "model.stream.completed", response: { content: parts } }, at: 50 }
    ]);

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const toolOnly = scriptedModel({ stream: true, streamDelayMs: 50, turns: [{ toolCalls: [call1] }] });
    const toolOnlyEvents: ModelStreamEvent[] = [];
    for await (const event of toolOnly.stream!(request())) toolOnlyEvents.push(event);
    expect(toolOnlyEvents).toEqual([
      { kind: "model.stream.tool_call", toolCall: call1 },
      { kind: "model.stream.completed", response: { content: "", toolCalls: [call1] } }
    ]);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops promptly when request.signal aborts mid-wait and cleans up timer and listener", async () => {
    vi.useFakeTimers();

    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    const model = scriptedModel({ stream: true, streamDelayMs: 50, turns: ["first second third"] });
    const seen: ModelStreamEvent[] = [];

    const outcome = (async () => {
      for await (const event of model.stream!(request("go", controller.signal))) {
        seen.push(event);
      }
      return null;
    })().catch((error: unknown) => error);

    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(seen).toEqual([{ kind: "model.stream.delta", content: "first " }]);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(25);
    await flushMicrotasks();
    expect(seen).toHaveLength(1);

    const stopReason = new Error("user stopped");
    controller.abort(stopReason);

    const error = await outcome;
    expect(error).toBe(stopReason);
    expect(seen).toEqual([{ kind: "model.stream.delta", content: "first " }]);
    expect(vi.getTimerCount()).toBe(0);
    expect(removeSpy.mock.calls.length).toBe(addSpy.mock.calls.length);

    const streamController = new AbortController();
    const streamed = scriptedModel({ stream: true, streamDelayMs: 50, turns: ["first second"] });
    const kinds: string[] = [];
    const streamOutcome = (async () => {
      for await (const event of streamModelResponse(streamed, request("go", streamController.signal))) {
        kinds.push(event.kind);
      }
      return null;
    })().catch((caught: unknown) => caught);

    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    expect(kinds).toEqual(["model.stream.started", "model.stream.delta"]);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(25);
    await flushMicrotasks();
    streamController.abort();

    const streamError = await streamOutcome;
    expect(streamError).toBeInstanceOf(Error);
    expect((streamError as Error).name).toBe("AbortError");
    expect(kinds).toEqual(["model.stream.started", "model.stream.delta", "model.stream.failed"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects at once with no timer when request.signal is already aborted", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const controller = new AbortController();
    controller.abort();

    const model = scriptedModel({ stream: true, streamDelayMs: 50, turns: ["hello world"] });
    const seen: ModelStreamEvent[] = [];
    const outcome = (async () => {
      for await (const event of model.stream!(request("go", controller.signal))) {
        seen.push(event);
      }
      return null;
    })().catch((error: unknown) => error);

    const error = await outcome;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
    expect(seen).toEqual([]);
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("removes the abort listener after each elapsed delay", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");

    const model = scriptedModel({ stream: true, streamDelayMs: 50, turns: ["one two"] });
    const done = (async () => {
      for await (const _event of model.stream!(request("go", controller.signal))) {
        // Consume every event.
      }
    })();

    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(50);
    await done;

    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(removeSpy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("yields the default event sequence with no timer when streamDelayMs is omitted or 0", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const call: ToolCall = { id: "c1", name: "add", arguments: { a: 1, b: 2 } };

    const defaultModel = scriptedModel({ stream: true, turns: [{ content: "Alpha beta", toolCalls: [call] }] });
    const zeroDelayModel = scriptedModel({
      stream: true,
      streamDelayMs: 0,
      turns: [{ content: "Alpha beta", toolCalls: [call] }]
    });

    const defaultEvents: ModelStreamEvent[] = [];
    for await (const event of defaultModel.stream!(request())) defaultEvents.push(event);

    const zeroEvents: ModelStreamEvent[] = [];
    for await (const event of zeroDelayModel.stream!(request())) zeroEvents.push(event);

    expect(defaultEvents).toEqual([
      { kind: "model.stream.delta", content: "Alpha " },
      { kind: "model.stream.delta", content: "beta" },
      { kind: "model.stream.tool_call", toolCall: call },
      { kind: "model.stream.completed", response: { content: "Alpha beta", toolCalls: [call] } }
    ]);
    expect(zeroEvents).toEqual(defaultEvents);

    const generated = scriptedModel({ streamDelayMs: 50, turns: ["Direct reply"] });
    expect(generated.stream).toBeUndefined();
    expect("streamDelayMs" in generated).toBe(false);
    expect(await generated.generate(request())).toEqual({ content: "Direct reply" });

    expect(setTimeoutSpy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("throws TypeError at construction for negative, NaN, infinite, or non-numeric streamDelayMs", () => {
    const invalid: unknown[] = [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "50", null];
    for (const value of invalid) {
      expect(() =>
        scriptedModel({ id: "bad", turns: ["x"], stream: true, streamDelayMs: value as number })
      ).toThrow(TypeError);
      expect(() =>
        scriptedModel({ id: "bad", turns: ["x"], streamDelayMs: value as number })
      ).toThrow('scriptedModel "bad": streamDelayMs must be a non-negative finite number.');
      expect(() =>
        functionModel({ id: "bad-fn", respond: () => "x", stream: true, streamDelayMs: value as number })
      ).toThrow(TypeError);
      expect(() =>
        functionModel({ id: "bad-fn", respond: () => "x", streamDelayMs: value as number })
      ).toThrow('functionModel "bad-fn": streamDelayMs must be a non-negative finite number.');
    }
  });
});
