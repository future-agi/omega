import { expect, it } from "vitest";
import { agent, createAgentTool, createOmega, type CreateAgentToolOptions } from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";

const provider = scriptedModel({ id: "child-model", turns: ["This fixture should not send a model request."] });
const child = agent({ id: "child", name: "Child", model: provider.id, instructions: "Answer.", memory: false });
const app = createOmega({ providers: [provider], agents: [child], autoTracing: false });
const base = {
  name: "researcher", description: "Ask for research.", inputSchema: { type: "object" },
  mapInput: () => "Research this.", selectOutput: () => "Answer"
};

it.each([
  { patch: { inputSchema: undefined }, problem: "the { app, agentId } form requires inputSchema to be a JSON Schema object" },
  { patch: { inputSchema: [] }, problem: "the { app, agentId } form requires inputSchema to be a JSON Schema object" },
  { patch: { mapInput: undefined }, problem: "the { app, agentId } form requires mapInput" },
  { patch: { selectOutput: undefined }, problem: "the { app, agentId } form requires selectOutput" },
  { patch: { agentId: undefined }, problem: "the { app, agentId } form requires agentId" },
  { patch: { agent: child }, problem: "provide either agent or app, not both" },
  { patch: { app: undefined, agentId: undefined }, problem: "provide either agent or app" }
])("checks at construction that $problem", ({ patch, problem }) => {
  expect(() => createAgentTool({ ...base, app, agentId: "child", ...patch } as CreateAgentToolOptions))
    .toThrow(`Invalid options for agent tool "researcher": ${problem}.`);
  expect(provider.calls).toBe(0);
});

it("names the standalone form when it lacks a selector", () => {
  expect(() => createAgentTool({ ...base, agent: child, selectOutput: null } as unknown as CreateAgentToolOptions))
    .toThrow('Invalid options for agent tool "researcher": the { agent } form requires selectOutput.');
  expect(provider.calls).toBe(0);
});
