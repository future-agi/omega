import { describe, expect, it } from "vitest";
import { agent, createOmega, tool, type ModelProvider, type ModelRequest } from "./index.js";

describe("agent() runtime options", () => {
  it("copies toolConcurrency, temperature, reliabilityPolicy and memoryConflictPolicy onto the spec", () => {
    const defined = agent({
      name: "Orders",
      instructions: "Look up orders.",
      toolConcurrency: 4,
      temperature: 0.2,
      reliabilityPolicy: { default: "fail_fast", perTool: { lookup: "forgiving" } },
      memoryConflictPolicy: { mode: "strict" }
    });
    expect(defined.spec.toolConcurrency).toBe(4);
    expect(defined.spec.temperature).toBe(0.2);
    expect(defined.spec.reliabilityPolicy).toEqual({ default: "fail_fast", perTool: { lookup: "forgiving" } });
    expect(defined.spec.memoryConflictPolicy).toEqual({ mode: "strict" });
    const plain = agent({ name: "Plain", instructions: "x" });
    for (const key of ["toolConcurrency", "temperature", "reliabilityPolicy", "memoryConflictPolicy"]) {
      expect(key in plain.spec).toBe(false);
    }
  });

  it("an agent's toolConcurrency runs its read-only calls in parallel", async () => {
    let inFlight = 0;
    let peak = 0;
    const lookup = tool({
      name: "lookup",
      description: "Look up one order.",
      inputSchema: { id: "string" },
      annotations: { readOnly: true },
      execute: async ({ id }: { id: string }) => {
        peak = Math.max(peak, ++inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight -= 1;
        return { id };
      }
    });
    const model: ModelProvider = {
      id: "fan-out",
      supports: ["text"],
      async generate(request: ModelRequest) {
        if (request.messages.some((message) => message.role === "tool")) return { content: "done" };
        return { content: "", toolCalls: ["A", "B", "C"].map((id, n) => ({ id: `c${n}`, name: "lookup", arguments: { id } })) };
      }
    };
    const orders = agent({ id: "orders", name: "Orders", instructions: "x", model: model.id, tools: [lookup], toolConcurrency: 3 });
    await createOmega({ providers: [model], agents: [orders] }).run("orders", "go");
    expect(peak).toBe(3);
  });
});
