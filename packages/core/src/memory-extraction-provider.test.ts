import { describe, expect, it } from "vitest";
import { defaultMemoryOntology } from "@omega/memory/ontology";
import { createOneKeyGatewayReplayScope, isOneKeyReplayForbidden, startOneKeyGatewayAttempt } from "./one-key-gateway-evidence.js";
import {
  extractMemoryCascade,
  conversationFactWriterFromProvider,
  ingestMemoryConversation,
  InMemoryMemoryStore,
  memoryExtractionCompletionFromProvider,
  modelCascadePassesFromProvider,
  modelStageFromProvider,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

/** A scripted provider: replies with the next canned text and records each request. */
function scripted(replies: readonly string[], oneKey = false): { provider: ModelProvider; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  let next = 0;
  return {
    requests,
    provider: {
      id: "scripted-extractor",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        // Local attempt evidence only; this fixture never opens a transport.
        if (oneKey) startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
        return { content: replies[Math.min(next++, replies.length - 1)] ?? "" };
      }
    }
  };
}

describe("memory extraction from a ModelProvider", () => {
  it.each(["started-error", "replacement-error", "invalid-reply"] as const)("never resends the same one-key call after %s, but permits a new call", async (outcome) => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "local-attempt-fixture", supports: ["text"],
      async generate() {
        calls++;
        const attempt = startOneKeyGatewayAttempt((text) => text);
        if (outcome !== "started-error") attempt.response({ dispatched: true });
        if (calls > 1) return { content: '{"facts":[]}' };
        if (outcome !== "invalid-reply") throw new Error("fixture replacement error");
        return { content: "not json" };
      }
    };
    const complete = memoryExtractionCompletionFromProvider(provider);
    const callReplay = createOneKeyGatewayReplayScope();
    let originalFailure: unknown;
    // This outer scope explicitly denotes continuations of ONE logical call, including a parser
    // replacing an invalid reply with an error. A reusable adapter alone is not a retry identity.
    await callReplay.run(async () => {
      if (outcome !== "invalid-reply") {
        originalFailure = await complete("same extraction").catch((failure: unknown) => failure);
        expect(isOneKeyReplayForbidden(originalFailure)).toBe(true);
      } else expect(await complete("same extraction")).toBe("not json");
      const replacement = callReplay.failure(new Error("parser or wrapper replaced the error"));
      expect(isOneKeyReplayForbidden(replacement)).toBe(true);
      await expect(complete("same extraction")).rejects.toThrow("MEMORY_EXTRACTION_REPLAY_FORBIDDEN");
      expect(calls).toBe(1);
    });
    if (outcome !== "invalid-reply") expect(isOneKeyReplayForbidden(originalFailure)).toBe(true);
    // A new invocation can even have identical text; neither prompt equality nor adapter lifetime
    // defines replay authority. The failed invocation above was sent once, never automatically retried.
    expect(await complete("same extraction")).toBe('{"facts":[]}');
    expect(calls).toBe(2);
  });

  it("sends two independent successful one-key extractions exactly once through one adapter", async () => {
    const { provider, requests } = scripted(["one", "two"], true);
    const complete = memoryExtractionCompletionFromProvider(provider);
    expect(await complete("same source text")).toBe("one");
    expect(await complete("same source text")).toBe("two");
    expect(requests).toHaveLength(2);
  });

  it("reuses a one-key model stage across independent documents without losing enrichment", async () => {
    const { provider, requests } = scripted([
      '{"entities":[{"name":"Ravi Menon","typeId":"person"}],"relations":[]}',
      '{"entities":[{"name":"Mira Shah","typeId":"person"}],"relations":[]}'
    ], true);
    const modelStage = modelStageFromProvider(provider);
    const first = await extractMemoryCascade("Ravi Menon approved the review.", { modelStage });
    const second = await extractMemoryCascade("Mira Shah approved the review.", { modelStage });
    expect(requests).toHaveLength(2);
    expect(first.entities.some((entity) => entity.normalizedName === "ravi menon")).toBe(true);
    expect(second.entities.some((entity) => entity.normalizedName === "mira shah")).toBe(true);
  });

  it("keeps the candidate, typing and relation calls usable on one one-key pass adapter", async () => {
    const { provider, requests } = scripted([
      '{"entities":[{"name":"Ravi Menon"}]}',
      '{"types":[{"name":"Ravi Menon","typeId":"person"}]}',
      '{"relations":[{"subject":"Ravi Menon","predicate":"knows","object":"Mira Shah"}]}'
    ], true);
    const passes = modelCascadePassesFromProvider(provider);
    const common = { text: "Ravi Menon knows Mira Shah.", ontology: defaultMemoryOntology() };
    expect(await passes.candidates!.propose({ ...common, known: [] })).toEqual([{ name: "Ravi Menon" }]);
    expect(await passes.typing!.propose({ ...common, untyped: [{ name: "Ravi Menon", kind: "person" }] }))
      .toEqual([{ name: "Ravi Menon", typeId: "person" }]);
    expect(await passes.relations!.propose({ ...common, entities: [{ name: "Ravi Menon" }, { name: "Mira Shah" }] }))
      .toEqual([{ subject: "Ravi Menon", predicate: "knows", object: "Mira Shah" }]);
    expect(requests).toHaveLength(3);
    for (const [index, task] of ["CANDIDATE", "TYPING", "RELATION"].entries()) {
      expect(String(requests[index]!.messages[0]!.content)).toContain(task);
    }
  });

  it("keeps separate ordinary non-one-key extraction windows usable", async () => {
    const { provider, requests } = scripted(["one", "two"]);
    const complete = memoryExtractionCompletionFromProvider(provider);
    expect(await complete("first")).toBe("one");
    expect(await complete("second")).toBe("two");
    expect(requests).toHaveLength(2);
  });
  it.each(["success", "replacement-error", "invalid-reply"] as const)("reuses a fact writer for independent windows after %s without resending either window", async (outcome) => {
    let calls = 0;
    const provider: ModelProvider = { id: "local-fact-attempt", supports: ["text"], async generate() {
      calls++;
      startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
      if (calls === 1 && outcome === "replacement-error") throw new Error("post-dispatch fact failure");
      return { content: calls === 1 && outcome === "invalid-reply" ? "not json" : '{"facts":[]}' };
    } };
    const factWriter = conversationFactWriterFromProvider(provider);
    const store = new InMemoryMemoryStore({ embedder: null });
    for (let index = 0; index < 2; index++) {
      const receipt = await ingestMemoryConversation({ conversationId: `window-${index}`, sessionId: "source",
        binding: { scope: "session", sessionId: "bound" }, participants: [{ id: "u", name: "Ari" }],
        turns: [{ turnId: "turn", turnIndex: 0, speaker: "u", role: "user", content: "I prefer tea." }]
      }, { store, factWriter });
      expect(receipt.rawRecords).toHaveLength(1);
      expect(receipt.factRecords).toEqual([]);
      expect(calls).toBe(index + 1);
    }
  });

  it("fact extraction uses one bounded tool-free completion with cancellation", async () => {
    const { provider, requests } = scripted(['{"facts":[]}']);
    const store = new InMemoryMemoryStore({ embedder: null });
    // W-ON-1: factWindows and assistantStatements default ON; pin the single newest-window, user-only call this test is about.
    await ingestMemoryConversation({
      conversationId: "bounded-conversation", sessionId: "source", binding: { scope: "session", sessionId: "bound" },
      participants: [{ id: "u", name: "Ari" }],
      turns: Array.from({ length: 10 }, (_, n) => ({ turnId: `t-${n}`, turnIndex: n, speaker: "u", role: "user" as const, content: "I prefer green tea.", timestamp: "2023-10-04" }))
    }, { store, factWriter: conversationFactWriterFromProvider(provider), factWindows: undefined, assistantStatements: false });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.maxOutputTokens).toBe(1024);
    expect(requests[0]!.tools).toEqual([]);
    expect(requests[0]!.signal).toBeInstanceOf(AbortSignal);
    const prompt = String(requests[0]!.messages[0]!.content);
    expect(prompt.length).toBeLessThanOrEqual(8000);
    const payload = JSON.parse(prompt.slice(prompt.indexOf("SOURCE_WINDOW\n") + "SOURCE_WINDOW\n".length));
    expect(payload.sources).toHaveLength(8);
    expect(payload).not.toHaveProperty("query");
    expect(payload).not.toHaveProperty("gold");
    expect(() => conversationFactWriterFromProvider(provider, { maxOutputTokens: Infinity })).toThrow();
  });

  it("modelStageFromProvider feeds a grounded proposal into the cascade, one tool-free call", async () => {
    const { provider, requests } = scripted([
      JSON.stringify({ entities: [{ name: "Ravi Menon", typeId: "person" }], relations: [] })
    ]);
    const text = "Ravi Menon approved the disbursement after the second review.";
    const result = await extractMemoryCascade(text, { modelStage: modelStageFromProvider(provider) });

    expect(result.entities.find((entity) => entity.normalizedName === "ravi menon")?.typeId).toBe("person");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.tools).toEqual([]);
    expect(requests[0]!.messages[0]!.role).toBe("user");
    expect(String(requests[0]!.messages[0]!.content)).toContain(text);
  });

  it("refuses an ungrounded proposal the provider makes up", async () => {
    const { provider } = scripted([JSON.stringify({ entities: [{ name: "Wolfgang Fabrications Ltd" }], relations: [] })]);
    const result = await extractMemoryCascade("The disbursement was approved.", { modelStage: modelStageFromProvider(provider) });
    expect(result.stats.modelRejectedUngrounded).toBe(1);
  });

  it("modelCascadePassesFromProvider runs the passes on the provider", async () => {
    const { provider, requests } = scripted(['{"entities":[],"relations":[]}']);
    await extractMemoryCascade("Ravi Menon approved it.", { passes: modelCascadePassesFromProvider(provider) });
    expect(requests.length).toBeGreaterThan(0);
  });

  it("joins text parts of a multimodal reply and passes maxOutputTokens", async () => {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "parts",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        return { content: [{ type: "text", text: "{\"a\":" }, { type: "text", text: "1}" }] };
      }
    };
    const complete = memoryExtractionCompletionFromProvider(provider, { maxOutputTokens: 256 });
    expect(await complete("hi")).toBe("{\"a\":1}");
    expect(requests[0]!.maxOutputTokens).toBe(256);
  });
});
