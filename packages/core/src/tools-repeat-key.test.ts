import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { runAgent, tool } from "./framework.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonObject, ToolCall, ToolDefinition } from "./types.js";

function lookupTool(
  name = "lookup",
  properties: JsonObject = {
    a: { type: "number" },
    b: { type: "number" },
    "a=1,b": { type: "number" }
  }
) {
  const executions: JsonObject[] = [];
  const lookup = tool({
    name,
    description: "Look up the exact supplied arguments.",
    inputSchema: { type: "object", properties, additionalProperties: false },
    annotations: {
      readOnly: true,
      idempotent: true,
      repeatPolicy: "reuse-until-mutation",
      risk: "low",
      approval: { mode: "never" }
    },
    execute: (input: JsonObject) => {
      const args = { ...input };
      delete args.callId;
      executions.push(args);
      return { tool: name, arguments: args };
    }
  });
  return { lookup, executions };
}

function call(id: string, args: JsonObject, name = "lookup"): ToolCall {
  return { id, name, arguments: args };
}

async function runCalls(calls: readonly ToolCall[], tools: ToolDefinition[], batched = true) {
  const model = scriptedModel({
    turns: [
      ...(batched ? [{ toolCalls: calls }] : calls.map((entry) => ({ toolCalls: [entry] }))),
      "done"
    ]
  });
  const output = await runAgent(
    {
      name: "repeat-key-agent",
      instructions: "Look up the requested arguments, then answer.",
      model: model.id,
      tools,
      sandbox: { mode: "none" }
    },
    "Inspect the requested values.",
    { providers: [model], memory: new InMemoryMemoryStore(), toolConcurrency: 4 }
  );
  return { output, model };
}

describe("tool repeat guard argument keys", () => {
  it.each([
    { schedule: "one batch", batched: true },
    { schedule: "separate model turns", batched: false }
  ])("executes delimiter-colliding arguments in $schedule and suppresses only the actual repeat", async ({ batched }) => {
    const { lookup, executions } = lookupTool();
    const first = { a: 1, b: 2 };
    const distinct = { "a=1,b": 2 };
    const { output, model } = await runCalls([
      call("first", first),
      call("distinct", distinct),
      call("repeat-distinct", { "a=1,b": 2 })
    ], [lookup], batched);

    // Both inputs are valid under the closed schema, but used to share "a=1,b=2".
    expect(executions).toEqual([first, distinct]);
    expect(output.toolResults.map((result) => result.ok)).toEqual([true, true, true]);
    expect(output.toolResults.slice(0, 2).map((result) => result.content)).toEqual([
      { tool: "lookup", arguments: first },
      { tool: "lookup", arguments: distinct }
    ]);
    expect(output.toolResults.slice(0, 2).map((result) => result.metadata?.repeatSuppressed)).toEqual([
      undefined, undefined
    ]);
    expect(output.toolResults[2]).toMatchObject({
      id: "repeat-distinct",
      ok: true,
      content: { repeated: true, priorCallId: "distinct" },
      metadata: { repeatSuppressed: true, priorCallId: "distinct" }
    });
    expect(model.requests.at(-1)?.messages.find((message) => message.toolCallId === "distinct")).toMatchObject({
      role: "tool",
      content: JSON.stringify({ tool: "lookup", arguments: distinct })
    });
    expect(output.content).toBe("done");
  });

  it("keeps tool names separate from argument property names containing colons", async () => {
    const first = lookupTool("lookup", { "part:a": { type: "number" } });
    const second = lookupTool("lookup:part", { a: { type: "number" } });
    const { output } = await runCalls([
      call("first-tool", { "part:a": 1 }),
      call("second-tool", { a: 1 }, "lookup:part"),
      call("repeat-second-tool", { a: 1 }, "lookup:part")
    ], [first.lookup, second.lookup]);

    // Previously both calls had the combined key "lookup:part:a=1".
    expect(first.executions).toEqual([{ "part:a": 1 }]);
    expect(second.executions).toEqual([{ a: 1 }]);
    expect(output.toolResults[1]).toMatchObject({
      id: "second-tool",
      ok: true,
      content: { tool: "lookup:part", arguments: { a: 1 } }
    });
    expect(output.toolResults[2]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true, priorCallId: "second-tool" }
    });
  });

  it("still suppresses an exact repeat when top-level properties are reordered", async () => {
    const { lookup, executions } = lookupTool();
    const { output } = await runCalls([
      call("original", { a: 1, b: 2 }),
      call("reordered", { b: 2, a: 1 })
    ], [lookup]);

    expect(executions).toEqual([{ a: 1, b: 2 }]);
    expect(output.toolResults[1]).toMatchObject({
      id: "reordered",
      ok: true,
      content: { repeated: true, priorCallId: "original" },
      metadata: { repeatSuppressed: true, priorCallId: "original" }
    });
  });

  it("still executes different values and remembers each successful argument object", async () => {
    const { lookup, executions } = lookupTool();
    const { output } = await runCalls([
      call("one", { a: 1 }),
      call("two", { a: 2 }),
      call("one-again", { a: 1 })
    ], [lookup]);

    expect(executions).toEqual([{ a: 1 }, { a: 2 }]);
    expect(output.toolResults.slice(0, 2).map((result) => result.content)).toEqual([
      { tool: "lookup", arguments: { a: 1 } },
      { tool: "lookup", arguments: { a: 2 } }
    ]);
    expect(output.toolResults[2]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true, priorCallId: "one" }
    });
  });

  it("still executes the same arguments again after a mutating tool runs", async () => {
    const { lookup, executions } = lookupTool();
    let mutations = 0;
    const mutate = tool({
      name: "mutate",
      description: "Change the state inspected by lookup.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnly: false, risk: "low", approval: { mode: "never" } },
      execute: () => ({ revision: ++mutations })
    });
    const { output } = await runCalls([
      call("before", { a: 1 }),
      call("repeat-before", { a: 1 }),
      call("mutation", {}, "mutate"),
      call("after", { a: 1 })
    ], [lookup, mutate]);

    expect(mutations).toBe(1);
    expect(executions).toEqual([{ a: 1 }, { a: 1 }]);
    expect(output.toolResults.map((result) => result.ok)).toEqual([true, true, true, true]);
    expect(output.toolResults[1]?.metadata).toMatchObject({ repeatSuppressed: true, priorCallId: "before" });
    expect(output.toolResults[3]).toMatchObject({
      id: "after",
      content: { tool: "lookup", arguments: { a: 1 } }
    });
    expect(output.toolResults[3]?.metadata?.repeatSuppressed).toBeUndefined();
  });

  it("still suppresses duplicate calls of a closed no-argument tool", async () => {
    const { lookup, executions } = lookupTool("lookup", {});
    const { output } = await runCalls([
      call("empty", {}),
      call("empty-again", {})
    ], [lookup]);

    expect(executions).toEqual([{}]);
    expect(output.toolResults[1]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true, priorCallId: "empty" }
    });
    expect(output.content).toBe("done");
  });
});
