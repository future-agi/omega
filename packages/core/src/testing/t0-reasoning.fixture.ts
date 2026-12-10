// Deterministic shape replay, not a live call and not the recorded reasoning text.
// Source: T1TAU2-CANARY-DEEPSEEK-EMPTY-001, task 2, harness-skeptic.
import { ChatCompletionsCompatibleProvider } from "../models.js";
import type { AgentSpec, ModelRequest } from "../types.js";

export const REASONING_CASES = [
  { label: "empty-stop", content: "", finishReason: "stop" },
  { label: "null-stop", content: null, finishReason: "stop" },
  { label: "empty-length", content: "", finishReason: "length" },
  { label: "null-length", content: null, finishReason: "length" }
] as const;
export type ReasoningCase = (typeof REASONING_CASES)[number];
export const REPLAY_AGENT: AgentSpec = {
  id: "t0-reasoning", name: "T0 replay", instructions: "Follow the test task.",
  model: "deepseek/deepseek-v4.1-flash", sandbox: { mode: "none" }
};
export function reasoningEnvelope(row: ReasoningCase) {
  return {
    model: REPLAY_AGENT.model,
    choices: [{ index: 0, finish_reason: row.finishReason as string,
      message: { role: "assistant", content: row.content as string | null,
        reasoning_content: "Synthetic reasoning-only fixture; no final answer.", tool_calls: [] } }],
    usage: { prompt_tokens: 4789, completion_tokens: 5171, total_tokens: 9960,
      completion_tokens_details: { reasoning_tokens: 5171 } }
  };
}
export function replayProvider(row: ReasoningCase, repairedContent?: string) {
  const requests: ModelRequest[] = [];
  const bodies: Record<string, unknown>[] = [];
  const transport = new ChatCompletionsCompatibleProvider({
    id: REPLAY_AGENT.model!, model: REPLAY_AGENT.model!, baseUrl: "https://t0.invalid/v1",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const envelope = reasoningEnvelope(row);
      if (bodies.length > 1 && repairedContent !== undefined) {
        envelope.choices[0]!.message.content = repairedContent;
        envelope.choices[0]!.finish_reason = "stop";
      }
      return new Response(JSON.stringify(envelope), { status: 200, headers: { "content-type": "application/json" } });
    }
  });
  // A real provider decoder behind a recording facade: raw null reaches the actual normalization seam.
  const provider = {
    id: transport.id, supports: ["text"] as const,
    async generate(request: ModelRequest) { requests.push(request); return transport.generate(request); }
  };
  const text = async () => {
    const response = await provider.generate({ agent: REPLAY_AGENT, messages: [{ role: "user", content: "test" }], tools: [], modalities: ["text"] });
    return typeof response.content === "string" ? response.content : "";
  };
  return { provider, requests, bodies, text };
}
