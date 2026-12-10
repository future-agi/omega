import { describe, expect, it } from "vitest";
import { agent, createOmega, runAgent, tool, type ModelProvider, type ModelRequest, type ToolResult } from "./index.js";

// A model that asks for `lookup` twice in its first turn, then answers once it sees tool results.
function twoCallModel(id: string, handoffTo?: string): ModelProvider {
  return {
    id,
    supports: ["text"],
    async generate(request: ModelRequest) {
      // Only this model's own calls count: a routed hop also carries the previous agent's tool turns.
      const results = request.messages.filter((message) => message.role === "tool" && String(message.toolCallId ?? "").startsWith(`${id}-`));
      if (results.length > 0) {
        return handoffTo !== undefined
          ? { content: "Handing off.", handoff: { toAgentId: handoffTo, reason: "Continue." } }
          : { content: `answered after ${results.length} results` };
      }
      return { content: "", toolCalls: ["A", "B"].map((key, n) => ({ id: `${id}-c${n}`, name: "lookup", arguments: { key } })) };
    }
  };
}

function countingLookup() {
  const ran: string[] = [];
  const lookup = tool({
    name: "lookup",
    description: "Look up a key.",
    inputSchema: { key: "string" },
    annotations: { readOnly: true },
    execute: ({ key }: { key: string }) => {
      ran.push(key);
      return { key };
    }
  });
  return { lookup, ran };
}

describe("app.run / runAgent forward runtime run options", () => {
  it("app.run(input, { maxToolCalls: 1 }) runs only the first call", async () => {
    const { lookup, ran } = countingLookup();
    const model = twoCallModel("two-calls");
    const app = createOmega({ providers: [model], agents: [agent({ id: "a", name: "A", instructions: "x", model: model.id, tools: [lookup] })] });
    const output = await app.run("go", { maxToolCalls: 1 });
    expect(ran).toEqual(["A"]);
    expect(output.toolResults).toHaveLength(2);
    expect(output.toolResults[1]?.ok).toBe(false);
  });

  it("runAgent forwards maxToolCalls and the loop hooks through run options", async () => {
    const { lookup, ran } = countingLookup();
    const model = twoCallModel("two-calls-hooks");
    const seen: string[] = [];
    let responses = 0;
    let plans = 0;
    let commits = 0;
    await runAgent({ name: "A", instructions: "x", model: model.id, tools: [lookup] }, "go", {
      providers: [model],
      run: {
        maxToolCalls: 1,
        onToolResult: (result: ToolResult) => {
          seen.push(`${result.name}:${result.ok}`);
          return undefined;
        },
        onModelResponse: () => {
          responses += 1;
        },
        onToolPlan: () => {
          plans += 1;
        },
        onTurnCommitted: () => {
          commits += 1;
        }
      }
    });
    expect(ran).toEqual(["A"]);
    expect(seen).toEqual(["lookup:true", "lookup:false"]);
    expect(responses).toBe(2);
    expect(plans).toBeGreaterThanOrEqual(1);
    expect(commits).toBeGreaterThanOrEqual(1);
  });

  it("a routed handoff hop gets the same options; maxToolCalls counts per hop", async () => {
    const { lookup, ran } = countingLookup();
    const first = twoCallModel("first-hop", "second");
    const second = twoCallModel("second-hop");
    const hookAgents: string[] = [];
    const app = createOmega({
      providers: [first, second],
      tools: [lookup],
      agents: [
        { id: "first", name: "First", instructions: "x", model: first.id, tools: ["lookup"], handoffs: ["second"] },
        { id: "second", name: "Second", instructions: "x", model: second.id, tools: ["lookup"] }
      ],
      defaultAgent: "first"
    });
    const output = await app.run("go", {
      maxHandoffs: 1,
      maxToolCalls: 1,
      onToolResult: (result: ToolResult) => {
        hookAgents.push(result.id);
        return undefined;
      }
    });
    expect(output.metadata?.handoffChain).toEqual(["first", "second"]);
    expect(ran).toEqual(["A", "A"]);
    expect(hookAgents).toEqual(["first-hop-c0", "first-hop-c1", "second-hop-c0", "second-hop-c1"]);
  });

  it("one toolCallBudget caps the whole routed chain, not each hop", async () => {
    const { lookup, ran } = countingLookup();
    const first = twoCallModel("budget-first", "second");
    const second = twoCallModel("budget-second");
    const app = createOmega({
      providers: [first, second],
      tools: [lookup],
      agents: [
        { id: "first", name: "First", instructions: "x", model: first.id, tools: ["lookup"], handoffs: ["second"] },
        { id: "second", name: "Second", instructions: "x", model: second.id, tools: ["lookup"] }
      ],
      defaultAgent: "first"
    });
    let remaining = 3;
    const output = await app.run("go", {
      maxHandoffs: 1,
      toolCallBudget: {
        claim(requested: number) {
          const admitted = Math.min(requested, remaining);
          remaining -= admitted;
          return { admitted, remaining };
        }
      }
    });
    expect(output.metadata?.handoffChain).toEqual(["first", "second"]);
    // Each hop plans two calls; the shared budget of 3 admits both of the first hop's and one of the second's.
    expect(ran).toEqual(["A", "B", "A"]);
    expect(remaining).toBe(0);
    expect(output.toolResults.filter((result) => result.ok === false)).toHaveLength(1);
  });

  it("session.run forwards the options too", async () => {
    const { lookup, ran } = countingLookup();
    const model = twoCallModel("two-calls-session");
    const app = createOmega({ providers: [model], agents: [agent({ id: "a", name: "A", instructions: "x", model: model.id, tools: [lookup] })] });
    await app.session({ userId: "u1" }).run("go", { maxToolCalls: 1 });
    expect(ran).toEqual(["A"]);
  });
});
