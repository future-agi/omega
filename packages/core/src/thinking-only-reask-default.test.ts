// A Chat Completions completion that carries only reasoning is asked again by default; `thinkingOnlyReask: false` restores a single call.
import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, JsonObject } from "./index.js";

const NUDGE = "Reply now: give your answer or call a tool.";
const spec: AgentSpec = { id: "a", name: "A", instructions: "Answer.", model: "cc-model", tools: [], sandbox: { mode: "none" } };

async function run(providerOptions: JsonObject): Promise<{ bodies: JsonObject[]; content: string }> {
  const bodies: JsonObject[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as JsonObject);
    const message = bodies.length === 1 ? { role: "assistant", content: "", reasoning_content: "hmm" } : { role: "assistant", content: "answer" };
    return new Response(JSON.stringify({ id: "c", choices: [{ index: 0, message, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }),
      { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  const provider = new ChatCompletionsCompatibleProvider({ id: "cc-model", model: "cc-model", baseUrl: "https://proxy.invalid/v1", apiKey: "k", fetch: fetchImpl, ...providerOptions } as never);
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), streaming: "off", maxTurns: 6 });
  const result = await runtime.run(spec, { input: "q" });
  return { bodies, content: result.content };
}
const nudged = (bodies: JsonObject[]) => bodies.filter((b) => (b.messages as { content: unknown }[]).some((m) => m.content === NUDGE)).length;

describe("thinking-only re-ask default", () => {
  it("re-asks a thinking-only completion with no option set", async () => {
    const { bodies, content } = await run({});
    expect(bodies).toHaveLength(2);
    expect(nudged(bodies)).toBe(1);
    expect(content).toBe("answer");
  });

  it("re-asks with thinkingOnlyReask: true", async () => {
    expect((await run({ thinkingOnlyReask: true })).bodies).toHaveLength(2);
  });

  it("sends no re-ask message with thinkingOnlyReask: false", async () => {
    const { bodies } = await run({ thinkingOnlyReask: false });
    expect(nudged(bodies)).toBe(0);
  });
});
