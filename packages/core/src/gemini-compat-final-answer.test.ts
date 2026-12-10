import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "./models.js";
import type { ModelRequest } from "./types.js";

// Recorded against generativelanguage.googleapis.com/v1beta/openai (gemini-2.5-flash, 2026-10-08): a
// request that ends a tool loop with tool_choice "none" over a history holding tool calls and tool
// results is answered 200 with {"choices":[{"index":0,"message":{"role":"assistant"}}]} and
// completion_tokens 0, no content and no finish_reason. The same history sent as plain text is answered.
const EMPTY = { choices: [{ index: 0, message: { role: "assistant" } }], usage: { completion_tokens: 0, prompt_tokens: 414, total_tokens: 414 } };

function capture() {
  const bodies: Record<string, any>[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "done" }, finish_reason: "stop" }] }), { status: 200 });
  }) as unknown as typeof fetch;
  return { bodies, fetchImpl };
}

const history: ModelRequest = {
  messages: [
    { role: "system", content: "Be brief." },
    { role: "user", content: "Refund A-1001." },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "lookup_order", arguments: { orderId: "A-1001" } }] },
    { role: "tool", toolCallId: "c1", name: "lookup_order", content: '{"totalUsd":20}' },
    { role: "system", content: "[FINAL RESPONSE REQUIRED] Answer now." }
  ],
  tools: [{ name: "lookup_order", description: "Look up an order.", inputSchema: { type: "object", properties: {} } }],
  toolChoice: "none"
} as never;

describe("google: final answer after tools", () => {
  it("documents the failure: the recorded empty reply carries no content", () => {
    expect((EMPTY.choices[0]!.message as { content?: string }).content).toBeUndefined();
  });

  it("sends a toolChoice 'none' turn as text: no tools, no tool_choice, no tool-call messages", async () => {
    const { bodies, fetchImpl } = capture();
    const provider = createProviderFromModel("google:gemini-2.5-flash", { apiKey: "k", fetch: fetchImpl, retry: false });
    expect((await provider.generate(history)).content).toBe("done");
    const body = bodies[0]!;
    expect(body.tools).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    expect(body.messages.some((m: any) => m.role === "tool" || m.tool_calls)).toBe(false);
    const roles = body.messages.map((m: any) => m.role);
    expect(roles).toEqual(["system", "user", "user", "system"]);
    expect(body.messages[2].content).toContain("lookup_order");
    expect(body.messages[2].content).toContain('{"totalUsd":20}');
  });

  it("leaves every other turn, and other vendors, as they were", async () => {
    const { bodies, fetchImpl } = capture();
    await createProviderFromModel("google:gemini-2.5-flash", { apiKey: "k", fetch: fetchImpl, retry: false }).generate({ ...history, toolChoice: "auto" } as never);
    expect(bodies[0]!.tools).toHaveLength(1);
    expect(bodies[0]!.messages.some((m: any) => m.role === "tool")).toBe(true);
    await createProviderFromModel("groq:openai/gpt-oss-20b", { apiKey: "k", fetch: fetchImpl, retry: false }).generate(history);
    expect(bodies[1]!.tool_choice).toBe("none");
    expect(bodies[1]!.messages.some((m: any) => m.role === "tool")).toBe(true);
  });
});
