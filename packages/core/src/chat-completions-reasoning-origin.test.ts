import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, type AgentSpec, type Message, type ModelProvider } from "./index.js";

// Reasoning is echoed only to the origin that returned it: the base URL and model id a request is SENT to. A transcript
// captured from one origin (after a fallback, a model switch or a resumed run) sends nothing to another. A router's
// per-response `provider` field is not the origin.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "chat-completions", sandbox: { mode: "none" } };
const tools = [{ name: "calc", description: "c", inputSchema: { type: "object", properties: {} } }];
const DETAILS = [{ type: "reasoning.text", text: "step one", signature: "sig-a", index: 0 }];
const call = (n: number) => ({ id: `c${n}`, type: "function", function: { name: "calc", arguments: "{\"expr\":\"1\"}" } });

function provider(baseUrl: string, model: string, bodies: Record<string, any>[], served: () => Record<string, unknown>): ModelProvider {
  let turn = 0;
  return new ChatCompletionsCompatibleProvider({
    id: `p:${model}`, model, baseUrl, apiKey: "k",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      turn += 1;
      return Response.json({ ...served(), choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", reasoning_details: DETAILS, tool_calls: [call(turn)] } }] });
    }
  });
}
const request = (messages: Message[]) => ({ agent, messages, tools, modalities: ["text"] }) as never;
const assistants = (body: Record<string, any>) => (body.messages as Array<Record<string, any>>).filter((m) => m.role === "assistant");
const REASONING_FIELDS = ["reasoning_details", "reasoning", "reasoning_content"];

describe("reasoning echo keys on the request origin", () => {
  it("a transcript captured from A sends no reasoning to B (different base URL)", async () => {
    const a: Record<string, any>[] = [], b: Record<string, any>[] = [];
    const first = (await provider("https://a.example.test/v1", "m", a, () => ({})).generate(request([{ role: "user", content: "go" }]))).toolCalls!;
    const messages: Message[] = [{ role: "user", content: "go" }, { role: "assistant", content: "", toolCalls: first }, { role: "tool", name: "calc", toolCallId: first[0]!.id, content: "1" }];
    await provider("https://b.example.test/v1", "m", b, () => ({})).generate(request(messages));
    for (const field of REASONING_FIELDS) expect(assistants(b[0]!)[0]).not.toHaveProperty(field);
  });

  it("a transcript captured from model X sends no reasoning to model Y on the same base URL", async () => {
    const a: Record<string, any>[] = [], b: Record<string, any>[] = [];
    const first = (await provider("https://a.example.test/v1", "x", a, () => ({})).generate(request([{ role: "user", content: "go" }]))).toolCalls!;
    const messages: Message[] = [{ role: "user", content: "go" }, { role: "assistant", content: "", toolCalls: first }, { role: "tool", name: "calc", toolCallId: first[0]!.id, content: "1" }];
    await provider("https://a.example.test/v1", "y", b, () => ({})).generate(request(messages));
    for (const field of REASONING_FIELDS) expect(assistants(b[0]!)[0]).not.toHaveProperty(field);
  });

  it("(control) the same origin echoes byte-equal", async () => {
    const bodies: Record<string, any>[] = [];
    const p = provider("https://a.example.test/v1", "m", bodies, () => ({}));
    const first = (await p.generate(request([{ role: "user", content: "go" }]))).toolCalls!;
    await p.generate(request([{ role: "user", content: "go" }, { role: "assistant", content: "", toolCalls: first }, { role: "tool", name: "calc", toolCallId: first[0]!.id, content: "1" }]));
    expect(JSON.stringify(assistants(bodies[1]!)[0]!.reasoning_details)).toBe(JSON.stringify(DETAILS));
  });

  it("(control) OpenRouter-shaped: same URL and model, a different served `provider` each turn, echoed on every turn", async () => {
    const bodies: Record<string, any>[] = [];
    let n = 0;
    const p = provider("https://openrouter.ai/api/v1", "vendor/model", bodies, () => ({ provider: ["Alpha", "Beta", "Gamma"][n++ % 3] }));
    const messages: Message[] = [{ role: "user", content: "go" }];
    for (let turn = 0; turn < 3; turn++) {
      const calls = (await p.generate(request([...messages]))).toolCalls!;
      messages.push({ role: "assistant", content: "", toolCalls: calls }, { role: "tool", name: "calc", toolCallId: calls[0]!.id, content: "1" });
    }
    await p.generate(request([...messages]));
    const last = assistants(bodies[3]!);
    expect(last).toHaveLength(3);
    for (const message of last) expect(JSON.stringify(message.reasoning_details)).toBe(JSON.stringify(DETAILS));
  });
});
