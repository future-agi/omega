import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, type AgentSpec, type Message, type ToolCall } from "./index.js";

// The reasoning echo is on by default for a Chat Completions route whose response carries a reasoning field, and only
// to the origin that returned it. `replayReasoningContent: false` stops the echo; direct OpenRouter keeps echoing
// `reasoning_details`; `deepseek-reasoner` stays off unless the option is `true`.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "chat-completions", sandbox: { mode: "none" } };
const tools = [{ name: "calc", description: "c", inputSchema: { type: "object", properties: {} } }];
const DETAILS = [{ type: "reasoning.text", text: "step one", signature: "sig-a", index: 0 }];

type Options = { baseUrl: string; model: string; replayReasoningContent?: boolean };

/** One tool turn whose response carries `fields`, then the follow-up request; returns the follow-up request body. */
async function followUp(options: Options, fields: Record<string, unknown>): Promise<Record<string, any>> {
  const bodies: Record<string, any>[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "route:m", apiKey: "k", ...options,
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        const call = { id: "c0", type: "function", function: { name: "calc", arguments: "{}" } };
        return Response.json({ choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", ...fields, tool_calls: [call] } }] });
      }
      return Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }] });
    }
  });
  const messages: Message[] = [{ role: "user", content: "go" }];
  const first = await provider.generate({ agent, messages: [...messages], tools, modalities: ["text"] } as never);
  const calls: ToolCall[] = first.toolCalls ?? [];
  messages.push({ role: "assistant", content: "", toolCalls: calls }, { role: "tool", name: "calc", toolCallId: calls[0]!.id, content: "1" });
  await provider.generate({ agent, messages: [...messages], tools, modalities: ["text"] } as never);
  return bodies[1]!;
}
const assistant = (body: Record<string, any>) => (body.messages as Array<Record<string, any>>).find((m) => m.role === "assistant")!;

describe("reasoning echo default", () => {
  it("echoes reasoning_details on a relay route with no option set", async () => {
    const body = await followUp({ baseUrl: "https://relay.example.test/v1", model: "deepseek/deepseek-v4.1-flash" }, { reasoning_details: DETAILS });
    expect(assistant(body).reasoning_details).toEqual(DETAILS);
  });

  it("echoes reasoning_content on a DeepSeek route with no option set", async () => {
    const body = await followUp({ baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" }, { reasoning_content: "thinking" });
    expect(assistant(body).reasoning_content).toBe("thinking");
  });

  it("stops the echo with replayReasoningContent: false on a relay route", async () => {
    const body = await followUp({ baseUrl: "https://relay.example.test/v1", model: "deepseek/deepseek-v4.1-flash", replayReasoningContent: false }, { reasoning_content: "thinking" });
    expect(assistant(body)).not.toHaveProperty("reasoning_content");
  });

  it("keeps direct OpenRouter echoing reasoning_details with the option false", async () => {
    const body = await followUp({ baseUrl: "https://openrouter.ai/api/v1", model: "z-ai/glm-5", replayReasoningContent: false }, { reasoning_details: DETAILS });
    expect(assistant(body).reasoning_details).toEqual(DETAILS);
  });

  it("keeps deepseek-reasoner off unless the option is true", async () => {
    const off = await followUp({ baseUrl: "https://api.deepseek.com/v1", model: "deepseek-reasoner" }, { reasoning_content: "thinking" });
    expect(assistant(off)).not.toHaveProperty("reasoning_content");
    const on = await followUp({ baseUrl: "https://api.deepseek.com/v1", model: "deepseek-reasoner", replayReasoningContent: true }, { reasoning_content: "thinking" });
    expect(assistant(on).reasoning_content).toBe("thinking");
  });

  it("sends no reasoning to a different origin than the one that returned it", async () => {
    const bodies: Record<string, any>[] = [];
    const call = { id: "c0", type: "function", function: { name: "calc", arguments: "{}" } };
    const a = new ChatCompletionsCompatibleProvider({ id: "a:m", model: "m", baseUrl: "https://a.example.test/v1", apiKey: "k",
      fetch: async () => Response.json({ choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", reasoning_content: "from a", tool_calls: [call] } }] }) });
    const b = new ChatCompletionsCompatibleProvider({ id: "b:m", model: "m", baseUrl: "https://b.example.test/v1", apiKey: "k",
      fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }] }); } });
    const messages: Message[] = [{ role: "user", content: "go" }];
    const first = await a.generate({ agent, messages: [...messages], tools, modalities: ["text"] } as never);
    messages.push({ role: "assistant", content: "", toolCalls: first.toolCalls ?? [] }, { role: "tool", name: "calc", toolCallId: "c0", content: "1" });
    await b.generate({ agent, messages: [...messages], tools, modalities: ["text"] } as never);
    expect(assistant(bodies[0]!)).not.toHaveProperty("reasoning_content");
  });
});
