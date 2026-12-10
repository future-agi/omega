import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import {
  AnthropicMessagesProvider, createDiagnoseFromProvider, createInternalReviewModelProvider, createIterativeCodegenFromProvider,
  createMetacognitionFromProvider, createModelHttpFetch, createOmega, createRelevanceJudgeFromProvider, generateViaStream,
  InMemoryModelResponseCache, withModelResponseCache, createBriefSynthesizerFromProvider, createChunkerFromProvider, decomposeTbTask,
  memoryExtractionCompletionFromProvider, proposeSocietyRoles,
  type AgentSpec, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent
} from "./index.js";
import { runSocietyDebate } from "./society-debate.js";

const judge: AgentSpec = { id: "judge", name: "judge", instructions: "Judge.", model: "anthropic" };
const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve)))); });

async function body(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

const sse = (event: Record<string, unknown>) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;

/**
 * Stands in for a model behind a proxy with a short response-header timeout: a non-streamed request
 * gets its headers only after `delayMs`; a streamed one gets them at once, pings, and the answer after `delayMs`.
 */
async function slowModelServer(answer: string, delayMs: number): Promise<{ url: string; streamed: boolean[]; caps: unknown[] }> {
  const streamed: boolean[] = [];
  const caps: unknown[] = [];
  const server = createServer(async (request, response) => {
    const sent = await body(request);
    const stream = sent.stream === true;
    streamed.push(stream);
    caps.push(sent.max_tokens);
    const usage = { input_tokens: 5, output_tokens: 3 };
    if (!stream) {
      setTimeout(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-test",
          content: [{ type: "text", text: answer }], stop_reason: "end_turn", usage }));
      }, delayMs);
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(sse({ type: "message_start", message: { id: "msg_1", model: "claude-test", usage: { input_tokens: 5 } } }));
    const ping = setInterval(() => response.write(sse({ type: "ping" })), 300);
    setTimeout(() => {
      clearInterval(ping);
      response.write(sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }));
      response.write(sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } }));
      response.write(sse({ type: "content_block_stop", index: 0 }));
      response.write(sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }));
      response.end(sse({ type: "message_stop" }));
    }, delayMs);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, streamed, caps };
}

function anthropic(baseUrl: string, fetch: typeof globalThis.fetch): AnthropicMessagesProvider {
  return new AnthropicMessagesProvider({ id: "anthropic", model: "claude-test", authMode: "apiKey", token: () => "sk-ant-api03-test", baseUrl, fetch });
}

/** Records which method each agent's request reached; stream() answers with one completed event. */
function recordingProvider(reply: (request: ModelRequest) => string): ModelProvider & { calls: { method: string; agentId: string }[] } {
  const calls: { method: string; agentId: string }[] = [];
  return {
    id: "recording",
    supports: ["text"],
    calls,
    async generate(request) {
      calls.push({ method: "generate", agentId: request.agent.id });
      return { content: reply(request) };
    },
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      calls.push({ method: "stream", agentId: request.agent.id });
      yield { kind: "model.stream.completed", response: { content: reply(request) } };
    }
  };
}

describe("internal model calls stream, so a proxy header timeout cannot cut them", () => {
  it("a confidence check through a 1.5 s header limit completes when the model needs 2 s", async () => {
    const server = await slowModelServer('{"confidence":0.8,"rationale":"grounded"}', 2_000);
    const provider = anthropic(server.url, createModelHttpFetch({ idleTimeoutMs: 1_500 }));
    const port = createMetacognitionFromProvider(createInternalReviewModelProvider(provider), judge);
    const assessment = await port.assessConfidence("answer the question", { admitted: ["fact"], lastAction: "read" });
    expect(assessment).toEqual({ confidence: 0.8, rationale: "grounded" });
    expect(server.streamed).toEqual([true]);
    // The review output allowance reaches the streamed wire as it does the generate wire.
    expect(server.caps).toEqual([4_096]);
  }, 15_000);

  it("control: the same call made with generate() is cut by the header limit (UND_ERR_HEADERS_TIMEOUT)", async () => {
    const server = await slowModelServer("late", 2_000);
    const provider = anthropic(server.url, createModelHttpFetch({ idleTimeoutMs: 1_500 }));
    const failure = await provider.generate({ agent: judge, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] })
      .then(() => undefined, (error: unknown) => error);
    expect(JSON.stringify(failure, Object.getOwnPropertyNames(failure ?? {})) + String((failure as { cause?: { code?: string } })?.cause?.code)
      + String(failure)).toMatch(/UND_ERR_HEADERS_TIMEOUT|Headers Timeout/i);
  }, 15_000);

  it("generateViaStream returns the generate path's usage, cache read and write tokens included", async () => {
    const usage = { input_tokens: 11, output_tokens: 4, cache_read_input_tokens: 7, cache_creation_input_tokens: 3 };
    const fetch = (async (_url: string, init?: RequestInit) => {
      const sent = JSON.parse(String(init?.body)) as { stream?: boolean };
      if (sent.stream !== true) {
        return new Response(JSON.stringify({ id: "msg_u", type: "message", role: "assistant", model: "claude-test",
          content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const events = [
        { type: "message_start", message: { id: "msg_u", model: "claude-test", usage: { ...usage, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
        { type: "message_stop" }
      ];
      return new Response(events.map(sse).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;
    const provider = anthropic("https://anthropic.test", fetch);
    const request: ModelRequest = { agent: judge, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] };
    const generated = await provider.generate(request);
    const streamed = await generateViaStream(provider, request);
    expect(streamed.content).toBe("ok");
    expect(streamed.usage).toEqual(generated.usage);
    expect(streamed.usage).toMatchObject({ cacheReadInputTokens: 7, cacheWriteInputTokens: 3 });
  });

  it("generateViaStream calls generate for a provider without stream(), and an aborted signal rejects before any call", async () => {
    let generated = 0;
    const plain: ModelProvider = { id: "plain", supports: ["text"], async generate() { generated += 1; return { content: "plain" }; } };
    const request: ModelRequest = { agent: judge, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] };
    expect((await generateViaStream(plain, request)).content).toBe("plain");
    const streaming = recordingProvider(() => "x");
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await expect(generateViaStream(streaming, { ...request, signal: controller.signal })).rejects.toThrow();
    expect(streaming.calls).toEqual([]);
    expect(generated).toBe(1);
  });

  it("an internal call through a response cache uses its generate, so a repeated review is a cache hit", async () => {
    const provider = recordingProvider(() => "cached");
    const cached = withModelResponseCache(provider, new InMemoryModelResponseCache());
    const request: ModelRequest = { agent: judge, messages: [{ role: "user", content: "same" }], tools: [], modalities: ["text"] };
    expect((await generateViaStream(cached, request)).content).toBe("cached");
    expect((await generateViaStream(cached, request)).content).toBe("cached");
    expect(provider.calls).toEqual([{ method: "generate", agentId: "judge" }]);
  });

  it("the confidence check, tool-forge codegen and diagnose, and the relevance judge call stream(), not generate()", async () => {
    const provider = recordingProvider((request) => {
      if (request.agent.id === "meta") return '{"confidence":0.6,"rationale":"ok"}';
      if (request.agent.id === "judge") return '{"similarity":0.5,"informationValue":0.5,"reliability":0.5,"recommendation":"admit-full"}';
      if (request.agent.id === "diagnose") return '{"rootCause":"x","fix":"y","retryable":true}';
      return JSON.stringify({ code: "export function run(){ return 1; }", description: "d", inputSchema: { type: "object" } });
    });
    await createMetacognitionFromProvider(createInternalReviewModelProvider(provider), { ...judge, id: "meta" })
      .assessConfidence("goal", { admitted: [], lastAction: "x" });
    await createRelevanceJudgeFromProvider(provider, judge).judge("goal", { id: "i1", text: "content", provenance: "web" }).catch(() => undefined);
    await createIterativeCodegenFromProvider(provider, { ...judge, id: "codegen" })
      .generate({ capability: "add", description: "add numbers" } as never, [], []).catch(() => undefined);
    await createDiagnoseFromProvider(provider, { ...judge, id: "diagnose" })
      ({ round: 1, code: "x", failedTests: ["t1"], sandboxResult: {} } as never).catch(() => undefined);
    expect(provider.calls.filter((call) => call.method === "generate")).toEqual([]);
    expect(new Set(provider.calls.map((call) => call.agentId))).toEqual(new Set(["meta", "judge", "codegen", "diagnose"]));
  });

  it("answer-time memory selection calls stream(), not generate()", async () => {
    const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
    for (let index = 0; index < 12; index += 1) {
      await store.put({ scope: "workspace", workspaceId: "w", orgId: "o", content: `orbit ledger note ${index}`, tags: [], importance: 0.5 });
    }
    const provider = recordingProvider((request) => request.agent.id === "omega-memory-selector" ? "[m1]" : "answer");
    const agent: AgentSpec = { id: "recall-agent", name: "Recall", model: "recording", instructions: "Answer.",
      memory: { enabled: true, scopes: ["workspace"], topK: 2 } };
    const app = createOmega({ providers: [provider], memory: store, agents: [agent], defaultAgent: agent.id });
    await app.run("orbit ledger", { workspaceId: "w", userId: "u", orgId: "o", sessionId: "s" });
    const selection = provider.calls.filter((call) => call.agentId === "omega-memory-selector");
    expect(selection.length).toBeGreaterThan(0);
    expect(selection.every((call) => call.method === "stream")).toBe(true);
  });
});


const methodsOf = (provider: { calls: { method: string; agentId: string }[] }, agentId: string): string[] =>
  provider.calls.filter((call) => call.agentId === agentId).map((call) => call.method);

describe("the remaining internal model calls stream: code-worker organs, society paths, memory extraction", () => {
  it("the code-worker chunker and fresh-start brief synthesizer call stream(), not generate()", async () => {
    const provider = recordingProvider((request) => request.agent.id === "chunker"
      ? '{"chunk":"dense","coversIds":["a"],"estTokens":3}'
      : '{"keyFacts":["fact"],"lessonsLearned":["lesson"],"frameShift":"try another way"}');
    const chunk = await createChunkerFromProvider(provider, { ...judge, id: "chunker" }).recode([{ id: "a", text: "raw item" }], "goal", 100);
    const brief = await createBriefSynthesizerFromProvider(provider, { ...judge, id: "brief" })
      .synthesize({ goal: "goal", lessons: [], stuckReason: "looping", compactionSummary: "summary" });
    expect(chunk.chunk).toBe("dense");
    expect(brief.frameShift).toBe("try another way");
    expect(methodsOf(provider, "chunker")).toEqual(["stream"]);
    expect(methodsOf(provider, "brief")).toEqual(["stream"]);
  });

  it("the society debate's cluster model, the role proposer and the task decomposition planner call stream(), not generate()", async () => {
    const provider = recordingProvider((request) => {
      if (request.agent.id === "society-debate-judge") return '{"clusters":[["a","b"]]}';
      if (request.agent.id === "society-role-proposer") {
        return JSON.stringify({ roles: [
          { name: "researcher", description: "gathers facts" }, { name: "reviewer", description: "checks claims" }, { name: "builder", description: "writes code" }
        ] });
      }
      return JSON.stringify({ mode: "society", rationale: "two steps", subtasks: [
        { id: "one", objective: "Gather the facts", role: "explore", dependsOn: [], successCriterion: "facts" },
        { id: "two", objective: "Write the report", role: "implement", dependsOn: ["one"], successCriterion: "report" }
      ] });
    });
    const debate = await runSocietyDebate({
      societyId: "s", subtaskId: "t", objective: "obj", debaters: ["a", "b"], rounds: 1,
      majority: (votes) => votes.filter((vote) => vote.approve).length * 2 > votes.length,
      execute: async (id) => `answer from ${id}`, clusterModel: provider
    });
    expect(debate.clusteredBy).toBe("model");
    const roles = await proposeSocietyRoles({ goal: "Write a researched report.", provider });
    expect(roles.ok).toBe(true);
    await decomposeTbTask({ taskInstruction: "Gather the facts, then write the report.", model: provider,
      preferDecomposition: true, refuseInstructionDecomposition: true });
    expect(methodsOf(provider, "society-debate-judge")).toEqual(["stream"]);
    expect(methodsOf(provider, "society-role-proposer")).toEqual(["stream"]);
    expect(methodsOf(provider, "tb-decomposition-planner")).toEqual(["stream"]);
  });

  it("after-turn memory extraction calls stream(), not generate()", async () => {
    const provider = recordingProvider(() => '{"facts":[]}');
    expect(await memoryExtractionCompletionFromProvider(provider)("Extract the facts.")).toBe('{"facts":[]}');
    expect(methodsOf(provider, "omega-memory-extractor")).toEqual(["stream"]);
  });

  it("memory extraction through a 1.5 s header limit completes when the model needs 2 s", async () => {
    const server = await slowModelServer('{"facts":[]}', 2_000);
    const provider = anthropic(server.url, createModelHttpFetch({ idleTimeoutMs: 1_500 }));
    const reply = await memoryExtractionCompletionFromProvider(provider, { maxOutputTokens: 256 })("Extract the facts.");
    expect(reply).toBe('{"facts":[]}');
    expect(server.streamed).toEqual([true]);
    expect(server.caps).toEqual([256]);
  }, 15_000);
});

export type { ModelResponse };
