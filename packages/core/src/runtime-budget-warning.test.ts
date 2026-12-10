import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, Message, ModelProvider, ModelRequest, ModelResponse } from "./index.js";

// Captures the messages the model sees each turn; keeps emitting a tool call so the loop runs to maxTurns.
class CapturingProvider implements ModelProvider {
  readonly id = "cap-model";
  readonly supports = ["text"] as const;
  readonly seen: Message[][] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.toolChoice === "none") {
      return { content: "Done." };
    }
    this.seen.push(request.messages);
    return { content: "working", toolCalls: [{ id: `t${this.seen.length}`, name: "noop", arguments: {} }] };
  }
}

const noop = defineTool({
  name: "noop",
  description: "no-op",
  inputSchema: { type: "object", properties: {} },
  async execute() { return { ok: true }; }
});

const agent: AgentSpec = {
  id: "budget-agent",
  name: "Budget Agent",
  instructions: "Do the task.",
  model: "cap-model",
  tools: ["noop"],
  sandbox: { mode: "none" }
};

function hasBudget(msgs: Message[]): boolean {
  return msgs.some((m) => typeof m.content === "string" && m.content.includes("[BUDGET]"));
}
function budgetText(msgs: Message[]): string | undefined {
  return msgs.map((m) => (typeof m.content === "string" ? m.content : "")).find((c) => c.includes("[BUDGET]"));
}

describe("runtime budget warning (final-turn deliverable nudge)", () => {
  it("injects [BUDGET] on the last 2 turns only, with a correct countdown", async () => {
    const provider = new CapturingProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(noop),
      trace: new InMemoryTraceSink(),
      maxTurns: 3
    });
    await runtime.run(agent, { input: "go", sessionId: "b1" });

    expect(provider.seen.length).toBe(3);
    // turn 0 (3 turns left) — NOT in the final-2 window
    expect(hasBudget(provider.seen[0]!)).toBe(false);
    // turn 1 (maxTurns-2) — warned, "2 turns remain"
    expect(hasBudget(provider.seen[1]!)).toBe(true);
    expect(budgetText(provider.seen[1]!)).toContain("2 turns remain");
    // turn 2 (last) — warned, singular "1 turn remain"
    expect(budgetText(provider.seen[2]!)).toContain("1 turn remain");
    expect(budgetText(provider.seen[2]!)).not.toContain("1 turns");
  });

  it("is transient — the warning does not accumulate across turns (one per turn, not stacked)", async () => {
    const provider = new CapturingProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(noop),
      trace: new InMemoryTraceSink(),
      maxTurns: 3
    });
    await runtime.run(agent, { input: "go", sessionId: "b2" });
    const count = (provider.seen[2]!).filter((m) => typeof m.content === "string" && m.content.includes("[BUDGET]")).length;
    expect(count).toBe(1); // exactly one budget line on the final turn, not one-per-prior-turn
  });

  it("single-turn runs (maxTurns:1) get no budget warning (avoid noise / preserve byte-identical short runs)", async () => {
    const provider = new CapturingProvider();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(noop),
      trace: new InMemoryTraceSink(),
      maxTurns: 1
    });
    await runtime.run(agent, { input: "go", sessionId: "b3" });
    expect(hasBudget(provider.seen[0]!)).toBe(false);
  });
});
