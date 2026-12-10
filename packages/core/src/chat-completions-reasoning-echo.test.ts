import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, type AgentSpec, type Message, type ModelProvider, type ToolCall } from "./index.js";

// The Chat Completions route echoes back the reasoning field each response carried (`reasoning_details`, else
// `reasoning`, else `reasoning_content`), in that same field and unmodified, whatever the base URL. This is how a
// meter or relay in front of OpenRouter keeps working.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "chat-completions", sandbox: { mode: "none" } };
const tools = [{ name: "calc", description: "c", inputSchema: { type: "object", properties: {} } }];
const RELAY = "https://relay.example.test/v1";
const DETAILS = [
  { type: "reasoning.text", text: "step one", signature: "sig-a", index: 0 },
  { type: "reasoning.encrypted", data: "BLOB", index: 1 }
];

type Fields = Record<string, unknown>;

function toolTurn(fields: Fields, streamed: boolean, n: number): Response {
  const call = { id: `c${n}`, type: "function", function: { name: "calc", arguments: "{\"expr\":\"1\"}" } };
  if (!streamed) {
    return Response.json({ choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", ...fields, tool_calls: [call] } }] });
  }
  const chunks = [
    { choices: [{ index: 0, delta: { role: "assistant", ...fields }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason: "tool_calls" }] }
  ];
  return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Runs `fieldsPerTurn.length` tool turns through the provider; returns the request bodies. */
async function run(fieldsPerTurn: Fields[], streamed: boolean, baseUrl = RELAY): Promise<Record<string, any>[]> {
  const bodies: Record<string, any>[] = [];
  let turn = 0;
  const provider: ModelProvider = new ChatCompletionsCompatibleProvider({
    id: "relay:m", model: "deepseek/deepseek-v4.1-flash", baseUrl, apiKey: "k",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const fields = fieldsPerTurn[turn];
      if (fields === undefined && streamed) {
        const done = [{ choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: "stop" }] }];
        return new Response(`${done.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (fields === undefined) return Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }] });
      return toolTurn(fields, streamed, turn++);
    }
  });
  const messages: Message[] = [{ role: "user", content: "go" }];
  for (let i = 0; i <= fieldsPerTurn.length; i++) {
    const request = { agent, messages: [...messages], tools, modalities: ["text"] } as never;
    let calls: ToolCall[] = [];
    if (!streamed) calls = (await provider.generate(request)).toolCalls ?? [];
    else for await (const event of provider.stream!(request)) if (event.kind === "model.stream.completed") calls = event.response.toolCalls ?? [];
    if (calls.length === 0) break;
    messages.push({ role: "assistant", content: "", toolCalls: calls }, { role: "tool", name: "calc", toolCallId: calls[0]!.id, content: "1" });
  }
  return bodies;
}

const assistants = (body: Record<string, any>) => (body.messages as Array<Record<string, any>>).filter((m) => m.role === "assistant");

for (const streamed of [false, true]) {
  const mode = streamed ? "streamed" : "non-streamed";
  describe(`reasoning echo on a relay URL (${mode})`, () => {
    it("echoes reasoning_details byte-equal", async () => {
      const bodies = await run([{ reasoning_details: DETAILS }], streamed);
      expect(assistants(bodies[1]!)[0]!.reasoning_details).toEqual(DETAILS);
      expect(JSON.stringify(assistants(bodies[1]!)[0]!.reasoning_details)).toBe(JSON.stringify(DETAILS));
    });

    it("echoes an empty reasoning_details as []", async () => {
      const bodies = await run([{ reasoning_details: [] }], streamed);
      expect(assistants(bodies[1]!)[0]).toHaveProperty("reasoning_details", []);
    });

    it("echoes reasoning in the reasoning field", async () => {
      const bodies = await run([{ reasoning: "thinking it over" }], streamed);
      const a = assistants(bodies[1]!)[0]!;
      expect(a.reasoning).toBe("thinking it over");
      expect(a).not.toHaveProperty("reasoning_content");
      expect(a).not.toHaveProperty("reasoning_details");
    });

    it("echoes reasoning_content in the reasoning_content field", async () => {
      const bodies = await run([{ reasoning_content: "deepseek thinking" }], streamed);
      const a = assistants(bodies[1]!)[0]!;
      expect(a.reasoning_content).toBe("deepseek thinking");
      expect(a).not.toHaveProperty("reasoning");
    });

    it("keeps each turn's reasoning with its own message across three tool turns", async () => {
      const turns = [{ reasoning_details: [{ type: "t", n: 1 }] }, { reasoning_details: [] }, { reasoning_details: [{ type: "t", n: 3 }, { type: "t", n: 4 }] }];
      const bodies = await run(turns, streamed);
      expect(bodies).toHaveLength(4);
      expect(assistants(bodies[3]!).map((m) => m.reasoning_details)).toEqual([[{ type: "t", n: 1 }], [], [{ type: "t", n: 3 }, { type: "t", n: 4 }]]);
    });

    it("sends a byte-identical request when no response carried a reasoning field", async () => {
      const bodies = await run([{}], streamed);
      const a = assistants(bodies[1]!)[0]!;
      expect(Object.keys(a).sort()).toEqual(["content", "role", "tool_calls"]);
    });

    it("direct OpenRouter still echoes reasoning_details (control)", async () => {
      const bodies = await run([{ reasoning_details: DETAILS }], streamed, "https://openrouter.ai/api/v1");
      expect(assistants(bodies[1]!)[0]!.reasoning_details).toEqual(DETAILS);
    });
  });
}
