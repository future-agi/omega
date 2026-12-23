// A thinking-only re-ask sends the request's reasoning effort one level lower per re-ask (xhigh → high → medium → low).
// A request with no effort, or an effort off that ladder, is re-asked as it was sent.
import { describe, expect, it } from "vitest";
import { ASK_AGAIN } from "./run-turn-context.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./index.js";

const NUDGE = "Reply now: give your answer or call a tool.";

/** Answers with only thinking `thinkingReplies` times, then with "answer"; keeps every request it gets. */
function thinkingProvider(thinkingReplies: number): { provider: ModelProvider; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "stub-model",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      return requests.length <= thinkingReplies
        ? { content: "", metadata: { thinkingOnly: true } }
        : { content: "answer" };
    }
  } as ModelProvider;
  return { provider, requests };
}

function spec(reasoningEffort?: string): AgentSpec {
  return {
    id: "a", name: "A", instructions: "Answer.", model: "stub-model", tools: [], sandbox: { mode: "none" },
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {})
  } as AgentSpec;
}

async function run(agent: AgentSpec, thinkingReplies: number, runOptions: Record<string, unknown> = {}): Promise<{ requests: ModelRequest[]; content: string }> {
  const { provider, requests } = thinkingProvider(thinkingReplies);
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), streaming: "off", maxTurns: 8 });
  const result = await runtime.run(agent, { input: "q" }, runOptions as never);
  return { requests, content: result.content };
}

const efforts = (requests: readonly ModelRequest[]) => requests.map((request) => request.reasoningEffort);
const endsOnNudge = (request: ModelRequest) => request.messages.at(-1)?.content === NUDGE;

/** A request as JSON without its signal, for a byte-level comparison. */
function wire(request: ModelRequest): string {
  const { signal: _signal, ...rest } = request as ModelRequest & { signal?: AbortSignal };
  return JSON.stringify(rest);
}

describe("thinking-only re-ask reasoning effort", () => {
  it("an agent effort of high is sent as medium on the first re-ask and low on the second", async () => {
    const { requests, content } = await run(spec("high"), 2);
    expect(requests).toHaveLength(3);
    expect(requests.slice(1).every(endsOnNudge)).toBe(true);
    expect(efforts(requests)).toEqual(["high", "medium", "low"]);
    expect(content).toBe("answer");
  });

  it("a run's modelSettings effort of medium steps to low and holds there", async () => {
    const { requests } = await run(spec(), 2, { modelSettings: { reasoningEffort: "medium" } });
    expect(efforts(requests)).toEqual(["medium", "low", "low"]);
  });

  it("an effort of xhigh steps to high on the first re-ask", async () => {
    const { requests } = await run(spec("xhigh"), 1);
    expect(efforts(requests)).toEqual(["xhigh", "high"]);
  });

  it("an effort off the ladder is re-asked as sent", async () => {
    const { requests } = await run(spec("max"), 2);
    expect(efforts(requests)).toEqual(["max", "max", "max"]);
  });

  it("a turn that is not a re-ask keeps the effort after a re-ask answered", async () => {
    const first = await run(spec("high"), 1);
    expect(efforts(first.requests)).toEqual(["high", "medium"]);
    const again = await run(spec("high"), 0);
    expect(efforts(again.requests)).toEqual(["high"]);
  });

  it("with no effort set, each re-ask is the first request plus the nudge, with no effort field", async () => {
    const { requests } = await run(spec(), 2);
    expect(requests).toHaveLength(3);
    for (const request of requests) expect(Object.hasOwn(request, "reasoningEffort")).toBe(false);
    const [first, second, third] = requests.map(wire);
    const withNudge = (request: ModelRequest) => wire({ ...request, messages: [...request.messages, { role: "user", metadata: ASK_AGAIN, content: NUDGE }] } as ModelRequest);
    expect(second).toBe(withNudge(requests[0]!));
    expect(third).toBe(second);
    expect(first).not.toBe(second);
  });
});
