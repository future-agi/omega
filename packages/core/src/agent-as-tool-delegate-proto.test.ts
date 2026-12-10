// A delegate's resume state and thread key never take a value from a polluted Object.prototype: a resume state with
// no session id of its own fails closed, and a polluted toJSON cannot merge two parent threads' delegate histories.
import { afterEach, describe, expect, it } from "vitest";
import { createAgentTool } from "./index.js";
import { agent } from "./framework.js";
import { NoopSandbox } from "./sandbox.js";
import { scriptedModel } from "./testing/scripted-model.js";
import type { JsonObject, RunOutput, ToolExecutionContext } from "./types.js";

const inputSchema: JsonObject = {
  type: "object", properties: { question: { type: "string", minLength: 1 } }, required: ["question"], additionalProperties: false
};
const prototype = Object.prototype as unknown as Record<string, unknown>;

function clean(): void {
  delete prototype.sessionId;
  delete prototype.toJSON;
}
afterEach(clean);

function context(): ToolExecutionContext {
  return {
    runId: "parent-run", traceId: "parent-trace", sessionId: "parent-session",
    agent: { id: "parent", name: "Parent", model: "echo", instructions: "Call the child." },
    sandbox: new NoopSandbox(),
    remember: async () => { throw new Error("The adapter must not write parent memory."); },
    learn: async () => undefined
  };
}

function echoDelegate() {
  let mapped = 0;
  const child = scriptedModel({ id: "child-model", turns: ['{"answer":"one"}', '{"answer":"two"}'] });
  const tool = createAgentTool({
    name: "ask_child", description: "Ask a specialist.",
    agent: agent({ id: "child", name: "Child", model: child.id, instructions: "Answer.", memory: false, tools: [] }),
    options: { providers: [child], autoTracing: false },
    inputSchema,
    // Pollution stays only until the input is mapped, so the child itself always runs on a clean prototype.
    mapInput: (input) => { mapped += 1; clean(); return String(input.question); },
    selectOutput: (output: RunOutput): JsonObject => JSON.parse(String(output.content)) as JsonObject
  });
  return { child, tool, mapped: () => mapped };
}

describe("createAgentTool: a polluted Object.prototype", () => {
  it("a resume state with no session id of its own fails closed before mapping, even when Object.prototype holds one", async () => {
    const { child, tool, mapped } = echoDelegate();
    const suspended: JsonObject = {
      protocol: "omega-agent-tool-suspension/v1",
      pendingToolTurn: { index: 0, messages: [{ role: "user", content: "File record r-1." }] }
    };
    Object.defineProperty(Object.prototype, "sessionId", { value: "polluted-session", configurable: true, writable: true, enumerable: false });
    await expect(tool.execute({ question: "File record r-1." }, { ...context(), suspended })).rejects.toThrow("Agent tool failed.");
    expect(mapped()).toBe(0);
    expect(child.calls).toBe(0);
  });

  it("a polluted toJSON does not merge two parent threads into one delegate history", async () => {
    const { child, tool } = echoDelegate();
    let installs = 0;
    // The thread key is built right after the context's session id is read; pollute toJSON from then until mapping.
    const sessionContext = (sessionId: string): ToolExecutionContext => {
      const value = context();
      let installed = false;
      Object.defineProperty(value, "sessionId", { enumerable: true, configurable: true, get: () => {
        if (!installed) {
          installed = true;
          installs += 1;
          Object.defineProperty(Object.prototype, "toJSON", { value: () => "one thread", configurable: true, writable: true, enumerable: false });
        }
        return sessionId;
      } });
      return value;
    };
    await tool.execute({ question: "First question." }, sessionContext("session-a"));
    await tool.execute({ question: "Second question." }, sessionContext("session-b"));
    expect(installs).toBe(2);
    expect(child.requests[1]?.messages.filter((message) => message.role !== "system").map((message) => [message.role, message.content]))
      .toEqual([["user", "Second question."]]);
  });
});
