// (r3) Call-limit edges and the opt-out. A thinking-only re-ask never leaves a run worse off than without it: it is sent only when a turn, a model call
// and spend are left for it. On the last turn the run does what it did before the re-ask existed (the finalization retry).
import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject } from "./index.js";

type Reply = { readonly content?: string; readonly reasoning?: JsonObject; readonly toolCalls?: JsonObject[] };
const thinking: Reply = { content: "", reasoning: { reasoning_content: "hmm" } };
const answer = (content: string): Reply => ({ content });
const toolCall: Reply = { content: "", toolCalls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{}" } }] };

function runtimeFor(replies: readonly Reply[], extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}, providerOptions: JsonObject = {}) {
  const bodies: JsonObject[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as JsonObject);
    const reply = replies[Math.min(bodies.length - 1, replies.length - 1)]!;
    const message = { role: "assistant", content: reply.content ?? "", ...(reply.reasoning ?? {}), ...(reply.toolCalls ? { tool_calls: reply.toolCalls } : {}) };
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    const finish = reply.toolCalls ? "tool_calls" : "stop";
    if ((bodies.at(-1) as JsonObject).stream !== true) {
      return new Response(JSON.stringify({ id: "c", choices: [{ index: 0, message, finish_reason: finish }], usage }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const chunk = (delta: JsonObject, reason: string | null) => `data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
    const { role: _role, tool_calls, ...rest } = message as JsonObject;
    const delta = { role: "assistant", ...rest, ...(tool_calls ? { tool_calls: (tool_calls as JsonObject[]).map((c, index) => ({ index, ...c })) } : {}) };
    const text = chunk(delta, null) + chunk({}, finish) + `data: ${JSON.stringify({ id: "c", choices: [], usage })}\n\ndata: [DONE]\n\n`;
    return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  const provider = new ChatCompletionsCompatibleProvider({ id: "cc-model", model: "cc-model", baseUrl: "https://proxy.invalid/v1", apiKey: "k", fetch: fetchImpl, ...providerOptions } as never);
  const tools = new ToolRegistry();
  tools.register(defineTool({ name: "lookup", description: "Look up.", inputSchema: { type: "object", properties: {}, additionalProperties: false }, async execute() { return { ok: true }; } }));
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace: new InMemoryTraceSink(), ...extra });
  return { runtime, bodies };
}
const spec = (tools: string[] = []): AgentSpec => ({ id: "a", name: "A", instructions: "Answer.", model: "cc-model", tools, sandbox: { mode: "none" } });
const NUDGE = "Reply now: give your answer or call a tool.";
const nudged = (bodies: JsonObject[]) => bodies.filter((b) => (b.messages as { content: unknown }[]).some((m) => m.content === NUDGE)).length;


type Outcome = string;
async function outcome(script: Reply[], maxTurns: number, maxModelCalls: number, finish: boolean, providerOptions: JsonObject): Promise<Outcome> {
  const { runtime } = runtimeFor(script, { maxTurns, maxModelCalls, ...(finish ? { onModelCallLimit: "finish" } : {}) } as never, providerOptions);
  try {
    const result = await runtime.run(spec(), { input: "q" });
    return `content:${result.content}|${String((result as { stopReason?: string }).stopReason)}`;
  } catch (error) {
    return `error:${(error as { code?: string }).code ?? (error as Error).name}`;
  }
}

describe("thinking-only re-ask at the call limit equals the run without it", () => {
  const scripts: Record<string, Reply[]> = {
    TA: [thinking, answer("A")], TTA: [thinking, thinking, answer("A")], TTTA: [thinking, thinking, thinking, answer("A")],
    TTTT: [thinking], TT: [thinking, thinking]
  };
  const worse: string[] = [];
  const better: string[] = [];
  for (const [name, script] of Object.entries(scripts)) {
    for (const maxTurns of [1, 2, 3]) {
      for (const maxModelCalls of [2, 3, 4, 5]) {
        for (const finish of [false, true]) {
          it(`${name} maxTurns ${maxTurns} maxModelCalls ${maxModelCalls} ${finish ? "finish" : "throw"}`, async () => {
            const base = await outcome(script, maxTurns, maxModelCalls, finish, { thinkingOnlyReask: false });
            const head = await outcome(script, maxTurns, maxModelCalls, finish, {});
            const headHasAnswer = head.startsWith("content:A");
            if (!headHasAnswer && head !== base) worse.push(`${name}/${maxTurns}/${maxModelCalls}/${finish}: base ${base} head ${head}`);
            if (headHasAnswer && base !== head) better.push(`${name}/${maxTurns}/${maxModelCalls}/${finish}`);
            expect(head === base || headHasAnswer, `base ${base} head ${head}`).toBe(true);
          });
        }
      }
    }
  }
  it("reports no case where the re-ask leaves the run worse off", () => {
    expect(worse).toEqual([]);
    console.log(`PROBE total ${Object.keys(scripts).length * 24} worse ${worse.length} better ${better.length}`);
  });
});

describe("thinkingOnlyReask: false", () => {
  it("sends no nudge and runs exactly as without the re-ask", async () => {
    const { runtime, bodies } = runtimeFor([thinking, answer("A")], { maxTurns: 6 }, { thinkingOnlyReask: false });
    await expect(runtime.run(spec(), { input: "q" })).resolves.toMatchObject({ content: "A" });
    expect(nudged(bodies)).toBe(0);
  });
  it("is on by default", async () => {
    const { runtime, bodies } = runtimeFor([thinking, answer("A")], { maxTurns: 6 });
    await runtime.run(spec(), { input: "q" });
    expect(nudged(bodies)).toBe(1);
  });
});
