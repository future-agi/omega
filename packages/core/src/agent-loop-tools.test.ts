import { describe, expect, it } from "vitest";
import { runAgent, tool, createOmega } from "./framework.js";
import { scriptedModel, functionModel } from "./testing/scripted-model.js";

// Black-box tests of the agent loop's tool calling through the public API (runAgent + a scripted model).
// Each one fails if the loop stops handing the model's tool calls, a tool's failure, or an unknown name back
// to the model the way the docs say.

const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({ id, name, arguments: args as never });

function adder() {
  const seen: unknown[] = [];
  const add = tool({
    name: "add",
    description: "Adds two numbers.",
    inputSchema: { a: "number", b: "number" },
    execute: ({ a, b }: { a: number; b: number }) => {
      seen.push([a, b]);
      return { sum: a + b };
    }
  });
  return { add, seen };
}

describe("agent loop: tool calling", () => {
  it("runs several tool calls of one turn and returns every result to the model in call order", async () => {
    const { add, seen } = adder();
    const model = scriptedModel({
      turns: [
        { toolCalls: [call("c1", "add", { a: 1, b: 2 }), call("c2", "add", { a: 10, b: 20 })] },
        "done"
      ]
    });
    const result = await runAgent({ name: "m", instructions: "x", model: model.id, tools: [add] }, "go", { providers: [model] });
    expect(seen).toEqual([[1, 2], [10, 20]]);
    expect(result.toolResults.map((r) => r.content)).toEqual([{ sum: 3 }, { sum: 30 }]);
    const toolMessages = model.requests[1]!.messages.filter((m) => m.role === "tool");
    expect(toolMessages.map((m) => m.toolCallId)).toEqual(["c1", "c2"]);
    expect(result.content).toBe("done");
  });

  it("hands a tool that throws back to the model as a failed result and lets the model recover", async () => {
    const boom = tool({
      name: "boom",
      description: "Always fails.",
      inputSchema: {},
      execute: () => {
        throw new Error("disk on fire");
      }
    });
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "boom")] }, "recovered"] });
    const result = await runAgent({ name: "m", instructions: "x", model: model.id, tools: [boom] }, "go", { providers: [model] });
    expect(result.toolResults).toHaveLength(1);
    expect(result.toolResults[0]!.ok).toBe(false);
    expect(result.toolResults[0]!.error).toContain("disk on fire");
    const shown = JSON.stringify(model.requests[1]!.messages.filter((m) => m.role === "tool"));
    expect(shown).toContain("disk on fire");
    expect(result.content).toBe("recovered");
  });

  it("answers an unknown tool name with a failed result and never executes anything", async () => {
    const { add, seen } = adder();
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "delete_everything", {})] }, "ok"] });
    const result = await runAgent({ name: "m", instructions: "x", model: model.id, tools: [add] }, "go", { providers: [model] });
    expect(seen).toEqual([]);
    expect(result.toolResults[0]!.ok).toBe(false);
    expect(result.toolResults[0]!.error ?? "").toMatch(/delete_everything/);
    expect(result.content).toBe("ok");
  });

  it("rejects arguments of the wrong type without running the tool body, and the next valid call runs", async () => {
    const { add, seen } = adder();
    const model = scriptedModel({
      turns: [
        { toolCalls: [call("c1", "add", { a: "one", b: 2 })] },
        { toolCalls: [call("c2", "add", { a: 1, b: 2 })] },
        "fin"
      ]
    });
    const result = await runAgent({ name: "m", instructions: "x", model: model.id, tools: [add] }, "go", { providers: [model] });
    expect(seen).toEqual([[1, 2]]);
    expect(result.toolResults.map((r) => r.ok)).toEqual([false, true]);
  });

  it("rejects a call with a missing required argument", async () => {
    const { add, seen } = adder();
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "add", { a: 1 })] }, "fin"] });
    const result = await runAgent({ name: "m", instructions: "x", model: model.id, tools: [add] }, "go", { providers: [model] });
    expect(seen).toEqual([]);
    expect(result.toolResults[0]!.ok).toBe(false);
  });

  it("offers the model exactly the tools the agent lists", async () => {
    const { add } = adder();
    const other = tool({ name: "other", description: "d", inputSchema: {}, execute: () => 1 });
    const model = scriptedModel({ turns: ["hi"] });
    const app = createOmega({ providers: [model], tools: [add, other], agents: [{ id: "a", name: "a", instructions: "x", model: model.id, tools: ["add"] }], defaultAgent: "a" });
    await app.run("hi");
    expect((model.requests[0]!.tools ?? []).map((t) => t.name)).toEqual(["add"]);
  });

  it("stops a run whose model keeps calling tools at maxToolCalls rather than looping forever", async () => {
    const { add, seen } = adder();
    const model = functionModel({ respond: (_r, { call: n }) => ({ toolCalls: [call(`c${n}`, "add", { a: n, b: 1 })] }) });
    const done = runAgent({ name: "m", instructions: "x", model: model.id, tools: [add] }, "go", { providers: [model], run: { maxToolCalls: 3 } as never });
    // A model that ignores the final-response turn fails closed instead of spinning.
    await expect(done).rejects.toMatchObject({ name: "OmegaFinalResponseRequiredError" });
    expect(seen).toHaveLength(3); // exactly maxToolCalls executions, no fourth
    expect(model.calls).toBeLessThan(12);
  });

  it("aborts a run whose signal fires during a slow tool and passes that signal to the tool", async () => {
    const controller = new AbortController();
    let toolSignal: AbortSignal | undefined;
    const slow = tool({
      name: "slow",
      description: "d",
      inputSchema: {},
      execute: async (_i: unknown, ctx: { signal?: AbortSignal }) => {
        toolSignal = ctx.signal;
        controller.abort(new Error("stop"));
        await new Promise((r) => setTimeout(r, 50));
        return 1;
      }
    });
    const model = scriptedModel({ turns: [{ toolCalls: [call("c1", "slow")] }, "never"] });
    await expect(
      runAgent({ name: "m", instructions: "x", model: model.id, tools: [slow] }, "go", { providers: [model], run: { signal: controller.signal } as never })
    ).rejects.toThrow("stop");
    expect(toolSignal).toBe(controller.signal); // the run's own signal reaches the tool body, not a detached one
    expect(toolSignal!.aborted).toBe(true);
    expect(model.calls).toBe(1);
  });
});
