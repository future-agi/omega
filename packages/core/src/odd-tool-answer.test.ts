import { expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { JsonValue, ModelProvider } from "./types.js";

const METHODS = { toString: "Returns a text.", valueOf: "Returns the value." };
it.each<[string, JsonValue]>([
  ["a result", { result: METHODS }],
  ["a status beside an error", { ok: false, status: METHODS }],
  [
    "the text of an MCP server",
    { content: [{ type: "text", text: JSON.stringify({ state: [METHODS] }) }] },
  ],
])("a run goes on after an answer that holds an object without a text: %s", async (_, answer) => {
  let asked = 0;
  const model: ModelProvider = {
    id: "m",
    supports: ["text"],
    async generate() {
      asked += 1;
      return asked === 1
        ? { content: "", toolCalls: [{ id: "c", name: "look_up", arguments: {} }] }
        : { content: "Done." };
    },
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register(
      defineTool({
        name: "look_up",
        description: "Looks it up.",
        inputSchema: { type: "object" },
        execute: () => answer,
      }),
    ),
  });
  const agent = { id: "a", name: "A", instructions: "", model: "m", tools: ["look_up"] };
  expect((await runtime.run(agent, { input: "Look it up." })).content).toBe("Done.");
});
