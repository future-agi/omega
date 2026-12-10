import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { createOmega, runAgent } from "./framework.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Turn 1 forges `triple`, turn 2 calls it (recording which tools the model was offered), turn 3 answers.
function forgeThenCall(offered: string[][]): ModelProvider {
  let turn = 0;
  return {
    id: "forge-then-call",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      turn += 1;
      offered.push(request.tools.map((tool) => tool.name));
      if (turn === 1) {
        return {
          content: "",
          toolCalls: [{
            id: "f1",
            name: "forge_tool",
            arguments: { name: "triple", description: "triple a number", code: "const triple = (input) => ({ n: input.x * 3 });", smokeTest: { input: { x: 2 }, expected: { n: 6 } } }
          }]
        };
      }
      if (turn === 2) return { content: "", toolCalls: [{ id: "t1", name: "triple", arguments: { x: 5 } }] };
      return { content: "done" };
    }
  };
}

describe("a toolkit's live registry as the app's tools", () => {
  it("createOmega({ tools: toolkit.registry }) offers and runs a tool forged earlier in the same run", async () => {
    const kit = createFullAccessAgentToolkit();
    const offered: string[][] = [];
    const model = forgeThenCall(offered);
    const app = createOmega({
      providers: [model],
      memory: new InMemoryMemoryStore(),
      tools: kit.registry,
      agents: [{ id: "a", name: "A", instructions: "x", model: model.id }]
    });
    const out = await app.run("triple 5");
    expect(offered[0]).not.toContain("triple");
    expect(offered[1]).toContain("triple");
    expect(out.toolResults.map((result) => [result.name, result.ok])).toEqual([["forge_tool", true], ["triple", true]]);
    expect(out.toolResults[1]?.content).toEqual({ n: 15 });
    // The app's registry and the toolkit's are one live set.
    expect(app.tools.get("triple")).toBe(kit.registry.get("triple"));
  });

  it("runAgent accepts the live registry too, and still validates input against each tool's schema", async () => {
    const kit = createFullAccessAgentToolkit();
    let turn = 0;
    const model: ModelProvider = {
      id: "bad-args",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turn += 1;
        return turn === 1 ? { content: "", toolCalls: [{ id: "s1", name: "tool_search", arguments: { query: 42 } }] } : { content: "done" };
      }
    };
    const out = await runAgent({ name: "A", instructions: "x", model: model.id }, "go", {
      providers: [model],
      memory: new InMemoryMemoryStore(),
      tools: kit.registry
    });
    expect(out.toolResults[0]?.ok).toBe(false);
    expect(out.toolResults[0]?.error).toMatch(/Invalid input for tool_search/);
  });
});
