import assert from "node:assert/strict";
import test from "node:test";
import { runTau2UserSimulatorTurn } from "./tau2-user-simulator.mjs";

function simulatorState() {
  return {
    kind: "tau2-user-simulator-state/v1",
    sourceCommit: "fixture",
    sourceTaskId: "fixture-task",
    systemPrompt: "Follow the private scenario and use tools for device observations.",
    initialAgentMessage: "Hi! How can I help you today?",
    model: { model: "fixture-model" },
    tools: [{
      name: "telecom_user_toggle_airplane_mode",
      nativeName: "toggle_airplane_mode",
      requestor: "user",
      description: "Toggle airplane mode.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    }],
    messages: [],
    turns: [],
  };
}

test("the scenario user executes private user tools and returns a generated follow-up", async () => {
  const requests = [];
  const responses = [
    {
      content: "",
      toolCalls: [{ id: "user-call-1", name: "toggle_airplane_mode", arguments: {} }],
    },
    { content: "I turned airplane mode off. What should I check next?" },
  ];
  const toolCalls = [];
  const persisted = [];
  const result = await runTau2UserSimulatorTurn({
    state: simulatorState(),
    input: { initial: true },
    provider: {
      async generate(request) {
        requests.push(request);
        return responses.shift();
      },
    },
    async callTool(tool, argumentsValue) {
      toolCalls.push({ tool: tool.name, arguments: argumentsValue });
      return { ok: true, result: "Airplane mode is now off" };
    },
    async persist(state) { persisted.push(structuredClone(state)); },
  });

  assert.equal(result.done, false);
  assert.equal(result.prompt, "I turned airplane mode off. What should I check next?");
  assert.deepEqual(toolCalls, [{ tool: "telecom_user_toggle_airplane_mode", arguments: {} }]);
  assert.equal(requests[0].messages[0].role, "system");
  assert.match(requests[0].messages[0].content, /private scenario/);
  assert.equal(requests[0].messages[1].role, "user");
  assert.equal(requests[0].messages[1].content, "Hi! How can I help you today?");
  assert.equal(requests[1].messages.at(-1).role, "tool");
  assert.equal(requests[1].messages.at(-1).toolCallId, "user-call-1");
  assert.equal(persisted.at(-1).turns[0].userToolCalls[0].surfaceName, "telecom_user_toggle_airplane_mode");
});

test("upstream stop markers end the conversation without fabricating another user prompt", async () => {
  const result = await runTau2UserSimulatorTurn({
    state: simulatorState(),
    input: { assistantOutput: "Your issue is fixed." },
    provider: { async generate() { return { content: "###STOP###" }; } },
    async callTool() { throw new Error("no tool expected"); },
  });

  assert.equal(result.done, true);
  assert.equal(result.reason, "###STOP###");
  assert.equal(Object.hasOwn(result, "prompt"), false);
});
