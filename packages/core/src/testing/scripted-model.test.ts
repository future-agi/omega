import { describe, expect, it } from "vitest";
import { runAgent, tool } from "../framework.js";
import type { ModelRequest, ModelStreamEvent } from "../types.js";
import { functionModel, scriptedModel } from "./scripted-model.js";
import { lastToolOutputs, toolOutputs } from "./tool-outputs.js";

const add = tool({
  name: "add",
  description: "Add two numbers.",
  inputSchema: { a: "number", b: "number" },
  execute: ({ a, b }: { a: number; b: number }) => ({ sum: a + b })
});

const request = (text: string): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "", model: "m" },
  messages: [{ role: "user", content: text }],
  tools: [],
  modalities: ["text"]
});

describe("scriptedModel", () => {
  it("plays turns in order, accepts strings and functions, and snapshots requests", async () => {
    const model = scriptedModel({
      id: "s",
      turns: [
        { content: "", toolCalls: [{ id: "c1", name: "add", arguments: { a: 2, b: 3 } }] },
        (req, { call }) => ({ content: `sum=${lastToolOutputs(req)[0]!.output.sum} on call ${call}` })
      ]
    });
    const result = await runAgent({ name: "Math", instructions: "Use add.", model: model.id, tools: [add] }, "2 + 3?", { providers: [model] });
    expect(result.content).toBe("sum=5 on call 2");
    expect(model.calls).toBe(2);
    // The snapshot keeps what the model saw at call time, although the runtime keeps appending messages.
    expect(model.requests[0]!.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(model.requests[1]!.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(toolOutputs(model.requests[1]!)).toEqual([{ name: "add", callId: "c1", output: { sum: 5 } }]);

    const texts = scriptedModel({ turns: ["hello"] });
    expect(texts.id).toBe("scripted");
    expect(texts.supports).toEqual(["text"]);
    expect(await texts.generate(request("hi"))).toEqual({ content: "hello" });
  });

  it("says clearly when the script runs out, records the refused call, and rethrows scripted errors", async () => {
    const model = scriptedModel({ id: "short", turns: ["only one"] });
    await model.generate(request("1"));
    await expect(model.generate(request("2"))).rejects.toThrow(
      'scriptedModel "short": script exhausted. The run asked for model call 2, but only 1 turn(s) are scripted. Add a turn, or find out why the agent kept going.'
    );
    expect(model.calls).toBe(2);
    const failing = scriptedModel({ turns: [new Error("provider is down")] });
    await expect(failing.generate(request("x"))).rejects.toThrow("provider is down");
    await expect(scriptedModel({ turns: [() => undefined as never] }).generate(request("x"))).rejects.toThrow(
      'scriptedModel "scripted": turn 1 returned undefined; return { content, toolCalls? } or a string.'
    );
    expect(() => scriptedModel({ turns: [] })).toThrow('scriptedModel "scripted": pass turns: [...] with at least one scripted reply.');
  });

  it("copies messages and tools when the call is made, so later mutation does not leak into the snapshot", async () => {
    const model = scriptedModel({ turns: ["a"] });
    const live = request("first");
    await model.generate(live);
    live.messages.push({ role: "assistant", content: "added later" });
    expect(model.requests[0]!.messages).toHaveLength(1);
    expect(model.requests[0]!.tools).toEqual([]);
  });

  it("fills a missing content with an empty string and copies extra provider fields", async () => {
    const model = scriptedModel({ id: "x", billing: "free", turns: [{ toolCalls: [{ id: "t", name: "add", arguments: {} }] }] });
    expect(model.billing).toBe("free");
    expect(await model.generate(request("go"))).toEqual({ toolCalls: [{ id: "t", name: "add", arguments: {} }], content: "" });
  });

  it("({ stream: true }) streams word deltas that the runtime reassembles", async () => {
    const model = scriptedModel({ id: "streamer", stream: true, turns: ["Streaming works end to end."] });
    const deltas: string[] = [];
    const result = await runAgent({ name: "S", instructions: "x", model: model.id }, "go", {
      providers: [model],
      run: {
        onModelStreamEvent: (event: ModelStreamEvent) => {
          if (event.kind === "model.stream.delta") deltas.push(String(event.content));
        }
      }
    });
    expect(deltas).toEqual(["Streaming ", "works ", "end ", "to ", "end."]);
    expect(result.content).toBe("Streaming works end to end.");
  });

  it("streams deltas, then tool calls, then one completed event", async () => {
    const call = { id: "c", name: "add", arguments: { a: 1, b: 2 } };
    const model = scriptedModel({ stream: true, turns: [{ content: "Adding now", toolCalls: [call] }] });
    const events: ModelStreamEvent[] = [];
    for await (const event of model.stream!(request("x"))) events.push(event);
    expect(events.map((event) => event.kind)).toEqual(["model.stream.delta", "model.stream.delta", "model.stream.tool_call", "model.stream.completed"]);
    expect(events[2]!.toolCall).toEqual(call);
    expect(events[3]!.response).toEqual({ content: "Adding now", toolCalls: [call] });
    expect(scriptedModel({ turns: ["x"] }).stream).toBeUndefined();
  });
});

describe("functionModel", () => {
  it("answers every call from one function and never runs out", async () => {
    const model = functionModel({ respond: (req, { call }) => `call ${call}: ${String(req.messages.at(-1)!.content)}` });
    expect(model.id).toBe("function");
    for (let n = 1; n <= 5; n += 1) {
      expect(await model.generate(request(`q${n}`))).toEqual({ content: `call ${n}: q${n}` });
    }
    expect(model.calls).toBe(5);
    expect(model.requests.map((req) => req.messages[0]!.content)).toEqual(["q1", "q2", "q3", "q4", "q5"]);
  });

  it("runs an agent, can fail a call, and names itself in errors", async () => {
    const model = functionModel({
      id: "fn",
      stream: true,
      respond: (req) => (lastToolOutputs(req).length === 0 ? { toolCalls: [{ id: "c1", name: "add", arguments: { a: 20, b: 22 } }] } : `sum ${lastToolOutputs(req)[0]!.output.sum}`)
    });
    const result = await runAgent({ name: "Math", instructions: "Use add.", model: model.id, tools: [add] }, "20 + 22?", { providers: [model] });
    expect(result.content).toBe("sum 42");
    await expect(functionModel({ respond: () => new Error("down") }).generate(request("x"))).rejects.toThrow("down");
    await expect(functionModel({ id: "bad", respond: () => 42 as never }).generate(request("x"))).rejects.toThrow('functionModel "bad": turn 1 returned 42');
    expect(() => functionModel({} as never)).toThrow('functionModel "function": pass respond');
  });
});
