// Real LangChain messages and its own OpenAI tool-call parser over local mock replies: no network, no key.
import {
  BaseChatModel,
  type BaseChatModelCallOptions,
} from "@langchain/core/language_models/chat_models";
import { AIMessage, AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import {
  convertLangChainToolCallToOpenAI,
  makeInvalidToolCall,
  parseToolCall,
} from "@langchain/core/output_parsers/openai_tools";
import type { ChatResult } from "@langchain/core/outputs";
import {
  type AgentSpec,
  type JsonObject,
  type ModelRequest,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
} from "@omega/core";
import { describe, expect, it } from "vitest";
import { fromLangChainChatModel, type LangChainChatModelLike } from "./index.js";

const SECRET = "sk-raw-argument-secret";
const MALFORMED = `{"query": "${SECRET}`;
const agent: AgentSpec = {
  id: "invalid-call-agent",
  name: "Invalid call agent",
  instructions: "Use lookup, then answer.",
  model: "langchain-chat",
  tools: ["lookup"],
};
const request: ModelRequest = {
  agent,
  messages: [{ role: "user", content: "Find omega." }],
  tools: [],
  modalities: ["text"],
};

interface RawToolCall {
  id?: string;
  type: "function";
  function: { name?: string; arguments: string };
}
type Reply = string | RawToolCall[] | AIMessage;

const call = (id: string | undefined, args: string): RawToolCall => ({
  ...(id === undefined ? {} : { id }),
  type: "function",
  function: { name: "lookup", arguments: args },
});
const nameless = (id: string, args: string): RawToolCall => ({
  id,
  type: "function",
  function: { arguments: args },
});

/** Reads an OpenAI-shaped reply the way LangChain's chat models do, with LangChain's own helpers. */
function toMessage(reply: Reply): AIMessage {
  if (reply instanceof AIMessage) return reply;
  if (typeof reply === "string") return new AIMessage(reply);
  const tool_calls = [];
  const invalid_tool_calls = [];
  for (const raw of reply) {
    try {
      tool_calls.push(parseToolCall(raw, { returnId: true }));
    } catch (error) {
      invalid_tool_calls.push(makeInvalidToolCall(raw, (error as Error).message));
    }
  }
  return new AIMessage({ content: "", tool_calls, invalid_tool_calls });
}

class MockChatModel extends BaseChatModel<BaseChatModelCallOptions> {
  readonly received: BaseMessage[][] = [];
  constructor(private readonly replies: Reply[]) {
    super({ maxRetries: 0 });
  }
  _llmType(): string {
    return "mock";
  }
  async _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.received.push(messages);
    const message = toMessage(this.replies[this.received.length - 1] ?? "no reply left");
    return { generations: [{ text: String(message.content), message }] };
  }
}

const provider = (model: MockChatModel) =>
  fromLangChainChatModel(model as unknown as LangChainChatModelLike, { id: agent.model });
const generate = (reply: Reply) => provider(new MockChatModel([reply])).generate(request);

async function run(replies: Reply[]) {
  const model = new MockChatModel(replies);
  const executed: unknown[] = [];
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider(model)),
    tools: new ToolRegistry().register({
      name: "lookup",
      description: "Look up a value",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
      execute: async (input: JsonObject) => {
        executed.push(input.query);
        return { found: true };
      },
    }),
    autoTracing: false,
  });
  const result = await runtime.run(agent, { input: "Find omega." });
  /** The calls and results of the last turn, as LangChain sends them to the vendor. */
  const replayed = (model.received[1] ?? []).flatMap((message) =>
    message instanceof AIMessage
      ? (message.tool_calls ?? []).map(convertLangChainToolCallToOpenAI)
      : [],
  );
  const answered = (model.received[1] ?? []).flatMap((message) =>
    "tool_call_id" in message ? [message.tool_call_id] : [],
  );
  return { result, executed, replayed, answered, wire: JSON.stringify(model.received) };
}

describe("LangChain invalid_tool_calls", () => {
  it("reports a malformed call as argumentsError, without the raw arguments", async () => {
    // LangChain's own error text quotes them, so it must not be passed on.
    expect(JSON.stringify(toMessage([call("call-1", MALFORMED)]).invalid_tool_calls)).toContain(
      SECRET,
    );
    const response = await generate([call("call-1", MALFORMED)]);
    expect(response.toolCalls).toEqual([
      {
        id: "call-1",
        name: "lookup",
        arguments: {},
        argumentsError: `arguments could not be parsed as a JSON object (${MALFORMED.length} characters)`,
      },
    ]);
    expect(JSON.stringify(response)).not.toContain(SECRET);
  });

  it("reports what LangChain's stream chunks reject: arguments that are no object, or a call with no id", async () => {
    const chunk = new AIMessageChunk({
      content: "",
      tool_call_chunks: [
        { type: "tool_call_chunk", index: 0, id: "call-1", name: "lookup", args: "[1]" },
        { type: "tool_call_chunk", index: 1, name: "lookup", args: '{"query":"x"}' },
      ],
    });
    expect(chunk.invalid_tool_calls).toHaveLength(2);
    const calls = (await generate(chunk as unknown as AIMessage)).toolCalls ?? [];
    expect(calls.map(({ name, arguments: args }) => ({ name, args }))).toEqual([
      { name: "lookup", args: {} },
      { name: "lookup", args: {} },
    ]);
    expect(calls.every((item) => item.argumentsError !== undefined)).toBe(true);
    expect(calls[1]?.id).toBeTruthy();
  });

  it("keeps valid calls as they were, next to a malformed one", async () => {
    const valid = { id: "call-1", name: "lookup", arguments: { query: "omega" } };
    expect((await generate([call("call-1", '{"query":"omega"}')])).toolCalls).toEqual([valid]);
    const mixed = (await generate([call("call-2", MALFORMED), call("call-1", '{"query":"omega"}')]))
      .toolCalls;
    expect(mixed).toEqual([
      valid,
      expect.objectContaining({ id: "call-2", argumentsError: expect.any(String) }),
    ]);
    expect((await generate([])).toolCalls).toEqual([]);
  });

  it("gives a malformed call its own id when it has none, an empty one or a repeated one", async () => {
    const response = await generate([
      call("same", '{"query":"omega"}'),
      call("same", MALFORMED),
      call("same", MALFORMED),
      call(undefined, MALFORMED),
      call("", MALFORMED),
    ]);
    const ids = response.toolCalls?.map((item) => item.id) ?? [];
    expect(ids).toHaveLength(5);
    expect(ids[0]).toBe("same");
    expect(new Set(ids).size).toBe(5);
    expect(ids.every(Boolean)).toBe(true);
  });

  it("lets the model correct a malformed call, which never runs", async () => {
    const { result, executed, wire } = await run([
      [call("call-1", MALFORMED)],
      [call("call-2", '{"query":"omega"}')],
      "Found omega.",
    ]);
    expect(executed).toEqual(["omega"]);
    expect(result.content).toBe("Found omega.");
    expect(result.toolResults?.map(({ id, ok }) => ({ id, ok }))).toEqual([
      { id: "call-1", ok: false },
      { id: "call-2", ok: true },
    ]);
    expect(result.toolResults?.[0]?.error).toContain("Re-send the call");
    expect(wire).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("runs the valid parallel call and refuses the malformed one, under distinct ids", async () => {
    const { result, executed, replayed, answered } = await run([
      [call("same", '{"query":"first"}'), call("same", MALFORMED)],
      [call("call-3", '{"query":"second"}')],
      "Done.",
    ]);
    expect(executed).toEqual(["first", "second"]);
    expect(result.content).toBe("Done.");
    expect(replayed).toHaveLength(2);
    expect(new Set(replayed.map((item) => item.id)).size).toBe(2);
    expect(answered).toEqual(replayed.map((item) => item.id));
  });

  it("refuses a malformed call that has no name, and replays it with one", async () => {
    const { result, executed, replayed } = await run([
      [nameless("call-1", MALFORMED)],
      [call("call-2", '{"query":"omega"}')],
      "Found omega.",
    ]);
    expect(executed).toEqual(["omega"]);
    expect(result.content).toBe("Found omega.");
    expect(replayed.map((item) => item.function.name)).toEqual(["unnamed_tool_call"]);
  });
});
