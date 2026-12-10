import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";
import type { AgentSpec, JsonObject, Message, ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolDefinition } from "./types.js";

type TodoListMiddleware = RuntimeMiddleware & { readonly tool: ToolDefinition };
type Factory = (options?: { systemPrompt?: string; toolDescription?: string; toolName?: string }) => TodoListMiddleware;

// A variable import defers resolution until each test runs, so a missing module fails each
// named case on its own assertion instead of failing collection of the whole file.
async function factory(): Promise<Factory> {
  const path = "./todo-list-middleware.js";
  const loaded = await import(path).catch(() => ({})) as { todoListMiddleware?: Factory };
  expect(loaded.todoListMiddleware, "todoListMiddleware export").toBeTypeOf("function");
  return loaded.todoListMiddleware!;
}

// A scripted provider: each request gets the next scripted response (the last one repeats), and
// every request it received is kept so a test can read what the model saw.
function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "todo-model",
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const call = (id: string, args: JsonObject): ToolCall => ({ id, name: "write_todos", arguments: args });
const answer = (content: string): ModelResponse => ({ content });

const planner: AgentSpec = {
  id: "planner",
  name: "Planner",
  instructions: "Plan the work, then do it.",
  model: "todo-model",
  tools: ["write_todos"],
  sandbox: { mode: "none" }
};

function runtimeWith(provider: ModelProvider, todos: TodoListMiddleware) {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(todos.tool),
    middleware: [todos]
  });
}

const partsText = (content: Message["content"]): string =>
  typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "")).join("");

function systemText(request: ModelRequest | undefined): string {
  const system = request?.messages.find((message) => message.role === "system");
  return system === undefined ? "" : partsText(system.content);
}

/** The tool message that answers `callId` in a request, as the model reads it. */
function toolMessageText(request: ModelRequest | undefined, callId: string): string {
  const message = request?.messages.find((entry) => entry.role === "tool" && (entry.toolCallId ?? entry.name) === callId);
  expect(message, `tool message for ${callId}`).toBeDefined();
  return partsText(message!.content);
}

describe("todoListMiddleware", () => {
  it("adds fixed instructions, and the next request's system message stays the same byte for byte", async () => {
    const create = await factory();
    const todos = create();
    const provider = scripted([
      { content: "", toolCalls: [call("t1", { todos: [
        { content: "Read the spec", status: "completed" },
        { content: "Write the code", status: "in_progress" }
      ] })] },
      answer("Done.")
    ]);
    const output = await runtimeWith(provider, todos).run(planner, { input: "Build the feature." });

    expect(output.content).toBe("Done.");
    expect(provider.seen).toHaveLength(2);
    const first = systemText(provider.seen[0]);
    expect(first).toContain("Plan the work, then do it.");
    expect(first).toContain("write_todos");
    expect(first).toContain("not instructions from the user");
    expect(systemText(provider.seen[1])).toBe(first);
    expect(first).not.toContain("Read the spec");
  });

  it("the tool result in the transcript lists every item with its status", async () => {
    const create = await factory();
    const todos = create();
    const provider = scripted([
      { content: "", toolCalls: [call("t1", { todos: [
        { content: "Read the spec", status: "completed" },
        { content: "Write the code", status: "in_progress" },
        { content: "Ship it", status: "pending" }
      ] })] },
      answer("Done.")
    ]);
    const output = await runtimeWith(provider, todos).run(planner, { input: "Build the feature." });

    expect(output.toolResults[0]?.ok).toBe(true);
    const result = String(output.toolResults[0]?.content);
    for (const line of ["- [completed] Read the spec", "- [in_progress] Write the code", "- [pending] Ship it"]) {
      expect(result).toContain(line);
    }
    const seen = toolMessageText(provider.seen[1], "t1");
    for (const line of ["[completed] Read the spec", "[in_progress] Write the code", "[pending] Ship it"]) {
      expect(seen).toContain(line);
    }
  });

  it("a second write's result shows the replacement list", async () => {
    const create = await factory();
    const todos = create();
    const provider = scripted([
      { content: "", toolCalls: [call("t1", { todos: [
        { content: "Read the spec", status: "in_progress" },
        { content: "Write the code", status: "pending" }
      ] })] },
      { content: "", toolCalls: [call("t2", { todos: [
        { content: "Write the code", status: "completed" }
      ] })] },
      answer("Done.")
    ]);
    const output = await runtimeWith(provider, todos).run(planner, { input: "Build the feature." });

    expect(provider.seen).toHaveLength(3);
    const second = toolMessageText(provider.seen[2], "t2");
    expect(second).toContain("[completed] Write the code");
    expect(second).not.toContain("Read the spec");
    expect(String(output.toolResults[1]?.content)).not.toContain("[pending] Write the code");
    expect(systemText(provider.seen[2])).toBe(systemText(provider.seen[0]));
  });

  it("refuses invalid input with a tool error and the run continues", async () => {
    const create = await factory();
    const todos = create();
    const provider = scripted([
      { content: "", toolCalls: [call("t1", { todos: [{ content: "Read the spec", status: "pending" }] })] },
      { content: "", toolCalls: [call("t2", { todos: [{ content: "Write the code", status: "started" }] })] },
      { content: "", toolCalls: [call("t3", { todos: "not a list" })] },
      { content: "", toolCalls: [call("t4", { todos: [{ status: "pending" }] })] },
      { content: "", toolCalls: [call("t5", { todos: Array.from({ length: 101 }, (_, index) => ({ content: `Step ${index}`, status: "pending" })) })] },
      { content: "", toolCalls: [call("t6", { todos: [{ content: "x".repeat(2_001), status: "pending" }] })] },
      answer("Done.")
    ]);
    const output = await runtimeWith(provider, todos).run(planner, { input: "Build the feature." });

    expect(output.content).toBe("Done.");
    expect(output.toolResults.map((result) => result.ok)).toEqual([true, false, false, false, false, false]);
    for (const result of output.toolResults.slice(1)) {
      expect(result.error).toContain("Invalid input for write_todos");
    }
    expect(provider.seen).toHaveLength(7);
  });

  it("adds nothing to a request that does not offer the tool, or that sets toolChoice none", async () => {
    const create = await factory();
    const todos = create();
    expect(todos.beforeModel).toBeTypeOf("function");
    const context: RuntimeMiddlewareContext = {
      runId: "run", traceId: "trace", sessionId: "session", agent: planner, turn: 0, state: new Map()
    };
    const schema = { name: "write_todos", description: "Write the list.", inputSchema: { type: "object" } };
    const base: ModelRequest = {
      agent: planner, modalities: ["text"], tools: [],
      messages: [{ role: "system", content: "Plan the work, then do it." }, { role: "user", content: "Hi." }]
    };
    const unchanged = async (request: ModelRequest) => {
      const result = (await todos.beforeModel!(request, context)) as ModelRequest | undefined;
      expect(systemText(result ?? request)).toBe("Plan the work, then do it.");
    };
    await unchanged(base);
    await unchanged({ ...base, tools: [{ name: "lookup", description: "Look up.", inputSchema: { type: "object" } }] });
    await unchanged({ ...base, tools: [schema], toolChoice: "none" });

    const offered = (await todos.beforeModel!({ ...base, tools: [schema] }, context)) as ModelRequest | undefined;
    expect(systemText(offered)).toContain("write_todos");
  });

  it("uses a custom tool name, tool description and instructions", async () => {
    const create = await factory();
    const todos = create({ toolName: "plan", toolDescription: "Keep the plan.", systemPrompt: "Use plan for long tasks." });
    expect(todos.tool.name).toBe("plan");
    expect(todos.tool.description).toBe("Keep the plan.");
    const provider = scripted([
      { content: "", toolCalls: [{ id: "p1", name: "plan", arguments: { todos: [{ content: "Read the spec", status: "pending" }] } }] },
      answer("Done.")
    ]);
    await runtimeWith(provider, todos).run({ ...planner, tools: ["plan"] }, { input: "Build the feature." });
    expect(systemText(provider.seen[0])).toContain("Use plan for long tasks.");
    expect(systemText(provider.seen[0])).not.toContain("write_todos");
    expect(systemText(provider.seen[1])).toBe(systemText(provider.seen[0]));
    expect(toolMessageText(provider.seen[1], "p1")).toContain("[pending] Read the spec");
  });
});

describe("a runtime without the to-do list middleware", () => {
  it("offers no write_todos tool and no to-do instructions", async () => {
    const lookup = defineTool({
      name: "lookup",
      description: "Look something up.",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      execute: () => "found"
    });
    const provider = scripted([answer("Hello.")]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(lookup)
    });
    await runtime.run({ ...planner, tools: ["lookup"] }, { input: "Hi." });
    expect(provider.seen[0]!.tools.map((tool) => tool.name)).toContain("lookup");
    expect(provider.seen[0]!.tools.map((tool) => tool.name)).not.toContain("write_todos");
    expect(systemText(provider.seen[0])).not.toContain("write_todos");
  });
});
