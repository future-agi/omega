import { describe, expect, it } from "vitest";

import { chatCompletionsModel, runAgent, tool } from "./framework.js";

/**
 * LIVE evidence for the OpenAI-compatible route (`chatCompletionsModel`) against a real llama.cpp server
 * (`llama-server`, CPU is enough for a 0.5B GGUF): a function tool the model calls with its own arguments, the
 * answer from the tool's result, and a streamed answer with usage. Skipped, with the reason, unless a server
 * answers at `LLAMA_CPP_BASE_URL` (default http://127.0.0.1:8080/v1). Tool calls need the server's `--jinja`
 * chat template.
 *
 *   docker run -p 8080:8080 -v <dir>:/models ghcr.io/ggml-org/llama.cpp:server -m /models/<model>.gguf --host 0.0.0.0 --jinja
 *   LLAMA_CPP_BASE_URL=http://127.0.0.1:8080/v1 pnpm --filter @omega/core exec vitest run src/chat-completions-llama-cpp.live.test.ts
 *
 * `OMEGA_LIVE_MODEL_LLAMA_CPP` names the model the server serves (default: the first one GET /models lists).
 */
const BASE_URL = (process.env.LLAMA_CPP_BASE_URL ?? "http://127.0.0.1:8080/v1").replace(/\/+$/, "");
const TIMEOUT = 240_000;

async function servedModel(): Promise<{ model?: string; reason?: string }> {
  try {
    const response = await fetch(`${BASE_URL}/models`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return { reason: `GET ${BASE_URL}/models returned ${response.status}` };
    const body = (await response.json()) as { data?: { id?: unknown }[] };
    const first = body.data?.[0]?.id;
    const model = process.env.OMEGA_LIVE_MODEL_LLAMA_CPP ?? (typeof first === "string" ? first : undefined);
    return model !== undefined ? { model } : { reason: `${BASE_URL}/models lists no model` };
  } catch {
    return { reason: `no llama.cpp server answered at ${BASE_URL}` };
  }
}

const served = await servedModel();
if (served.reason !== undefined) console.warn(`[chat-completions-llama-cpp.live] SKIPPED: ${served.reason}`);

/** The provider, with a fetch that records each request body and each JSON response before passing it on. */
function local() {
  const bodies: Record<string, unknown>[] = [];
  const recording: typeof fetch = async (input, init) => {
    if (typeof init?.body === "string") bodies.push(JSON.parse(init.body) as Record<string, unknown>);
    return fetch(input, init);
  };
  const provider = chatCompletionsModel({ id: "llama-cpp", baseUrl: BASE_URL, model: served.model!, apiKey: "", timeoutMs: TIMEOUT, fetch: recording });
  return { provider, bodies };
}

describe.skipIf(served.model === undefined)(`chatCompletionsModel against a llama.cpp server (${BASE_URL}, ${served.model ?? "no model"})`, () => {
  // The question needs the tool: an order's status is not something a model can know (a 0.5B model answers
  // "27 + 15" itself and skips an add tool, so arithmetic would not prove a call).
  it("calls a function tool with the model's own arguments, then answers from its result", { timeout: TIMEOUT }, async () => {
    const { provider, bodies } = local();
    const calls: Array<{ orderId: string }> = [];
    const getOrderStatus = tool({
      name: "get_order_status",
      description: "Status of one order, by its id such as A-1001.",
      inputSchema: { orderId: "string" },
      execute: ({ orderId }: { orderId: string }) => {
        calls.push({ orderId });
        return { orderId, status: "shipped" };
      }
    });
    const result = await runAgent(
      { name: "Orders", instructions: "Use get_order_status to look orders up.", model: provider.id, temperature: 0, tools: [getOrderStatus] },
      "What is the status of order A-1001?",
      { providers: [provider] }
    );
    // The tool ran once, on the id the model chose, and the request after it carried the tool's result.
    expect(calls).toEqual([{ orderId: "A-1001" }]);
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    expect((bodies[0]!.tools as Array<{ function: { name: string } }>).map((t) => t.function.name)).toEqual(["get_order_status"]);
    const second = bodies[1]!.messages as Array<{ role: string; content?: unknown }>;
    expect(second.some((m) => m.role === "tool" && JSON.stringify(m.content).includes("shipped"))).toBe(true);
    expect(String(result.content).toLowerCase()).toContain("shipped");
    expect(result.toolResults.map((r) => r.ok)).toEqual([true]);
  });

  it("streams the answer as several deltas that join to it, and reads usage from the last chunk", { timeout: TIMEOUT }, async () => {
    const { provider, bodies } = local();
    const deltas: string[] = [];
    const result = await runAgent(
      { name: "Helper", instructions: "Answer in one short sentence.", model: provider.id, temperature: 0 },
      "Name the capital of France.",
      {
        providers: [provider],
        run: {
          onModelStreamEvent: (event) => {
            if (event.kind === "model.stream.delta" && typeof event.content === "string") deltas.push(event.content);
          }
        }
      }
    );
    expect(bodies[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join("").trim()).toBe(String(result.content).trim());
    expect(String(result.content)).toMatch(/Paris/);
    expect(result.usage?.outputTokens ?? 0).toBeGreaterThan(0);
  });
});
