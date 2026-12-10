import { expect, it } from "vitest";
import { agent, createAgentTool, createOmega } from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonObject, RunOutput } from "./types.js";

it("builds an app-backed agent tool before the app registers its agent", async () => {
  const child = scriptedModel({ id: "child-model", turns: ["late registered answer"] });
  const app = createOmega({ providers: [child], agents: [], autoTracing: false });
  const tool = createAgentTool({
    app, agentId: "child", name: "ask_child", description: "Ask the child.",
    inputSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
    mapInput: (input: JsonObject) => String(input.question),
    selectOutput: (output: RunOutput) => String(output.content)
  });
  app.registerAgent(agent({ id: "child", name: "Child", model: child.id, instructions: "Answer.", memory: false }));
  expect(tool.name).toBe("ask_child");
  expect(child.calls).toBe(0);
});
