import { describe, expect, it, vi } from "vitest";
import { ownField } from "./own-fields.js";
import { InMemoryThreadStore, type ThreadStore } from "./thread-memory.js";
import type { Message, ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import type { RetrieverDocument } from "./history-aware-retriever.js";
import type { RetrievalChatEngine, RetrievalChatEngineOptions } from "./retrieval-chat-engine.js";

// Keep RED failures in named tests, rather than failing test collection on the missing module.
async function create(options: RetrievalChatEngineOptions): Promise<RetrievalChatEngine> {
  const modulePath = "./retrieval-chat-engine.js";
  const loaded: unknown = await import(modulePath).catch(() => undefined);
  const factory = loaded === undefined ? undefined : ownField(loaded, "createRetrievalChatEngine");
  expect(typeof factory, "createRetrievalChatEngine must be exported").toBe("function");
  return (factory as (options: RetrievalChatEngineOptions) => RetrievalChatEngine)(options);
}

const aurora: RetrieverDocument = { id: "aurora", pageContent: "The Aurora camera costs fifty dollars.", metadata: { source: "catalog" } };
const nimbus: RetrieverDocument = { id: "nimbus", pageContent: "The Nimbus lens ships in blue.", metadata: { source: "catalog" } };

/** A scripted provider: a rephrase call (recognized by its instructions) and an answer call each reply from a queue. */
function fixture(options: { answers?: string[]; rephrased?: string[]; docs?: RetrieverDocument[] } = {}) {
  const answers = [...(options.answers ?? ["Fifty dollars."])], rephrased = [...(options.rephrased ?? ["Aurora camera price"])];
  const requests: ModelRequest[] = [];
  const generate = vi.fn(async (request: ModelRequest): Promise<ModelResponse> => {
    requests.push(request);
    const rephrasing = request.agent.id === "omega-history-aware-retriever";
    return { content: (rephrasing ? rephrased : answers).shift() ?? "", usage: { inputTokens: 10, outputTokens: 2 } };
  });
  const provider: ModelProvider = { id: "fake", supports: ["text"], generate };
  const queries: string[] = [];
  const retriever = { invoke: vi.fn(async (query: string) => { queries.push(query); return options.docs ?? [aurora, nimbus]; }) };
  const answerRequests = () => requests.filter((request) => request.agent.id !== "omega-history-aware-retriever");
  const promptOf = (request: ModelRequest) => request.messages.map((message) => typeof message.content === "string" ? message.content : "").join("\n");
  return { provider, retriever, generate, requests, queries, answerRequests, promptOf };
}
const base = (f: ReturnType<typeof fixture>, extra: Partial<RetrievalChatEngineOptions> = {}): RetrievalChatEngineOptions =>
  ({ retriever: f.retriever, provider: f.provider, ...extra });

describe("createRetrievalChatEngine", () => {
  it("first turn retrieves with the raw message and answers from the retrieved context", async () => {
    const f = fixture();
    const engine = await create(base(f));
    const turn = await engine.chat("How much is the Aurora?");
    expect(f.queries).toEqual(["How much is the Aurora?"]);
    expect(f.requests).toHaveLength(1);
    expect(f.promptOf(f.requests[0]!)).toContain("The Aurora camera costs fifty dollars.");
    expect(turn.answer).toBe("Fifty dollars.");
    expect(turn.standaloneQuestion).toBe("How much is the Aurora?");
    expect(turn.usage.inputTokens).toBe(10);
  });

  it("a follow-up is condensed with history into a standalone question before retrieval", async () => {
    const f = fixture({ answers: ["Fifty dollars.", "Blue."], rephrased: ["Which colour does the Nimbus lens ship in"] });
    const engine = await create(base(f));
    await engine.chat("How much is the Aurora?");
    const turn = await engine.chat("And the colour of the lens?");
    expect(f.queries).toEqual(["How much is the Aurora?", "Which colour does the Nimbus lens ship in"]);
    expect(turn.standaloneQuestion).toBe("Which colour does the Nimbus lens ship in");
    const rephrase = f.requests.find((request) => request.agent.id === "omega-history-aware-retriever")!;
    expect(f.promptOf(rephrase)).toContain("How much is the Aurora?");
    expect(f.promptOf(rephrase)).toContain("Fifty dollars.");
    expect(f.queries).toHaveLength(2);
  });

  it("context mode retrieves with the raw message even with history", async () => {
    const f = fixture({ answers: ["Fifty dollars.", "Blue."] });
    const engine = await create(base(f, { mode: "context" }));
    await engine.chat("How much is the Aurora?");
    const turn = await engine.chat("And the colour of the lens?");
    expect(f.queries).toEqual(["How much is the Aurora?", "And the colour of the lens?"]);
    expect(f.requests.some((request) => request.agent.id === "omega-history-aware-retriever")).toBe(false);
    expect(turn.standaloneQuestion).toBe("And the colour of the lens?");
    expect(f.promptOf(f.answerRequests()[1]!)).toContain("Fifty dollars.");
  });

  it("returns sources with ids, content, metadata and score", async () => {
    const f = fixture({ docs: [{ ...aurora, metadata: { source: "catalog", score: 0.75 } }, { pageContent: "No id here.", metadata: {} }] });
    const engine = await create(base(f));
    const turn = await engine.chat("How much is the Aurora?");
    expect(turn.sources).toEqual([
      { id: "aurora", pageContent: aurora.pageContent, metadata: { source: "catalog", score: 0.75 }, score: 0.75 },
      { pageContent: "No id here.", metadata: {} }
    ]);
  });

  it("appends the user turn and the answer to the thread store after a successful turn", async () => {
    const f = fixture();
    const threadStore = new InMemoryThreadStore();
    const engine = await create(base(f, { threadStore, threadId: "t1" }));
    await engine.chat("How much is the Aurora?");
    const stored = await threadStore.load("t1");
    expect(stored).toEqual([{ role: "user", content: "How much is the Aurora?" }, { role: "assistant", content: "Fifty dollars." }]);
    expect(JSON.stringify(stored)).not.toContain("catalog");
    expect(await engine.history()).toEqual(stored);
  });

  it("a failed turn appends nothing to history", async () => {
    const f = fixture();
    const threadStore = new InMemoryThreadStore();
    const append = vi.spyOn(threadStore, "append");
    f.retriever.invoke.mockRejectedValueOnce(new Error("index offline"));
    const engine = await create(base(f, { threadStore, threadId: "t1" }));
    await expect(engine.chat("How much is the Aurora?")).rejects.toMatchObject({ code: "retrieval_failed" });
    f.generate.mockRejectedValueOnce(new Error("model offline"));
    await expect(engine.chat("How much is the Aurora?")).rejects.toMatchObject({ code: "model_failed" });
    expect(append).not.toHaveBeenCalled();
    expect(await engine.history()).toEqual([]);
    const memory = await create(base(f));
    f.generate.mockRejectedValueOnce(new Error("model offline"));
    await expect(memory.chat("How much is the Aurora?")).rejects.toMatchObject({ code: "model_failed" });
    expect(await memory.history()).toEqual([]);
  });

  it("keeps at most maxHistoryMessages of history in the prompt", async () => {
    const f = fixture({ answers: ["answer one", "answer two", "answer three"], rephrased: ["q two", "q three"] });
    const engine = await create(base(f, { maxHistoryMessages: 2 }));
    await engine.chat("question one");
    await engine.chat("question two");
    await engine.chat("question three");
    const prompt = f.promptOf(f.answerRequests()[2]!);
    expect(prompt).toContain("question two");
    expect(prompt).toContain("answer two");
    expect(prompt).not.toContain("question one");
    expect(prompt).not.toContain("answer one");
    expect((await engine.history()).map((message) => message.content)).toEqual(["question two", "answer two", "question three", "answer three"].slice(-2));
  });

  it("reset clears the history of one thread and leaves others", async () => {
    const f = fixture({ answers: ["a1", "a2", "a3"] });
    const engine = await create(base(f));
    await engine.chat("first", { threadId: "one" });
    await engine.chat("second", { threadId: "two" });
    await engine.reset("one");
    expect(await engine.history("one")).toEqual([]);
    expect((await engine.history("two")).map((message) => message.content)).toEqual(["second", "a2"]);
    const before = f.requests.length;
    await engine.chat("third", { threadId: "one" });
    expect(f.requests.slice(before).some((request) => request.agent.id === "omega-history-aware-retriever")).toBe(false);
    const store: ThreadStore = new InMemoryThreadStore();
    const stored = await create(base(f, { threadStore: store, threadId: "s" }));
    await stored.chat("fourth");
    await stored.reset();
    expect(await stored.history()).toEqual([]);
    await stored.chat("fifth");
    expect((await stored.history()).map((message) => message.content).slice(0, 1)).toEqual(["fifth"]);
  });

  it("streamChat yields sources first, then text, then done, and stores the full answer", async () => {
    const f = fixture();
    const threadStore = new InMemoryThreadStore();
    const engine = await create(base(f, { threadStore, threadId: "t1" }));
    const events: { type: string; [key: string]: unknown }[] = [];
    for await (const event of engine.streamChat("How much is the Aurora?")) events.push(event as { type: string });
    expect(events.map((event) => event.type)).toEqual(["sources", "text", "done"]);
    expect((events[0]!.sources as unknown[]).length).toBe(2);
    expect(events.filter((event) => event.type === "text").map((event) => event.text).join("")).toBe("Fifty dollars.");
    expect(events[2]).toMatchObject({ answer: "Fifty dollars.", standaloneQuestion: "How much is the Aurora?" });
    expect((await threadStore.load("t1")).at(-1)).toEqual({ role: "assistant", content: "Fifty dollars." });
  });

  it("errors are typed and carry no message, document or model text", async () => {
    const f = fixture();
    const secret = "never-print-this-sentence";
    f.retriever.invoke.mockRejectedValueOnce(new Error(secret));
    const engine = await create(base(f));
    const failure = await engine.chat(`${secret} question`).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as { name: string }).name).toBe("RetrievalChatEngineError");
    expect((failure as { code: string }).code).toBe("retrieval_failed");
    const model = fixture();
    model.generate.mockRejectedValueOnce(new Error(secret));
    const second = await (await create(base(model))).chat(`${secret} question`).then(() => undefined, (error: unknown) => error) as Error;
    expect((second as unknown as { code: string }).code).toBe("model_failed");
    for (const error of [failure as Error, second]) {
      expect(error.message).not.toContain(secret);
      expect(error.message).not.toContain("Aurora");
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(secret);
    }
    await expect(engine.chat("")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(engine.chat(7 as unknown as string)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("an aborted signal stops before retrieval and nothing is stored", async () => {
    const f = fixture();
    const threadStore = new InMemoryThreadStore();
    const append = vi.spyOn(threadStore, "append");
    const engine = await create(base(f, { threadStore, threadId: "t1" }));
    const controller = new AbortController(); controller.abort();
    await expect(engine.chat("How much is the Aurora?", { signal: controller.signal })).rejects.toMatchObject({ code: "aborted" });
    expect(f.retriever.invoke).not.toHaveBeenCalled();
    expect(f.generate).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it("reset with a store that caps its reads keeps using the turns after the reset", async () => {
    const f = fixture({ answers: ["a1", "a2", "a3", "a4"], rephrased: ["r2", "r4"] });
    const inner = new InMemoryThreadStore();
    // Reads like FileThreadStore({ maxMessages: 4 }): the newest four messages, without a leading assistant reply.
    const capped: ThreadStore = {
      load: async (id) => { const kept = (await inner.load(id)).slice(-4); while (kept[0]?.role === "assistant") kept.shift(); return kept; },
      append: (id, messages) => inner.append(id, messages)
    };
    const engine = await create(base(f, { threadStore: capped, threadId: "s" }));
    await engine.chat("first");
    await engine.chat("second");
    await engine.reset();
    expect(await engine.history()).toEqual([]);
    await engine.chat("third");
    await engine.chat("fourth");
    expect((await engine.history()).map((message) => message.content)).toEqual(["third", "a3", "fourth", "a4"]);
    expect(f.queries).toEqual(["first", "r2", "third", "r4"]);
    expect(f.promptOf(f.answerRequests()[3]!)).toContain("third");
    expect((await inner.load("s")).length).toBe(8);
  });

  it("an oversized history is cut to fit, so later turns on the thread still answer", async () => {
    const f = fixture({ answers: ["a1", "a2", "a3"], rephrased: ["r2", "r3"] });
    const engine = await create(base(f));
    // Each message is 60,004 characters, about 24,000 approximate tokens; two of them pass the default budget.
    const long = (tag: string) => `${tag} ${"word ".repeat(12_000)}`;
    await engine.chat(long("one"));
    await engine.chat(long("two"));
    const turn = await engine.chat(long("three"));
    expect(turn.answer).toBe("a3");
    expect(f.promptOf(f.answerRequests()[2]!).length).toBeLessThan(40_000);
  });

  it("an empty retrieval rejects with no_context and stores nothing", async () => {
    const f = fixture({ docs: [] });
    const threadStore = new InMemoryThreadStore();
    const append = vi.spyOn(threadStore, "append");
    const engine = await create(base(f, { threadStore, threadId: "t1" }));
    await expect(engine.chat("hello")).rejects.toMatchObject({ name: "RetrievalChatEngineError", code: "no_context" });
    expect(f.generate).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(await engine.history()).toEqual([]);
  });

  it("ignores options polluted onto Object.prototype", async () => {
    // Options come from the caller's own objects (and their own prototypes, as ownField reads them), never from Object.prototype.
    const keys = { mode: "context", threadId: "inherited", maxHistoryMessages: 0, systemPrompt: "inherited prompt", threadStore: undefined };
    const previous = new Map<string, PropertyDescriptor | undefined>();
    try {
      for (const [key, value] of Object.entries(keys)) {
        previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
        Object.defineProperty(Object.prototype, key, { value, writable: true, configurable: true });
      }
      const f = fixture();
      const engine = await create(Object.assign(Object.create({}) as RetrievalChatEngineOptions, { retriever: f.retriever, provider: f.provider }));
      await engine.chat("first question");
      await engine.chat("second question");
      expect(f.requests.some((request) => request.agent.id === "omega-history-aware-retriever")).toBe(true);
      expect(f.requests.map((request) => f.promptOf(request)).join("\n")).not.toContain("inherited prompt");
      expect((await engine.history("default")).length).toBe(4);
      await expect(create(Object.create({ retriever: f.retriever }) as RetrievalChatEngineOptions)).rejects.toThrow();
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      }
    }
  });
});
