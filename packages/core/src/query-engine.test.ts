import { describe, expect, it as vitestIt } from "vitest";
import type * as Engine from "./query-engine.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolExecutionContext } from "./types.js";

// Loaded before the tests rather than imported statically, so a missing or broken module fails each test by name.
let createQueryEngine: typeof Engine.createQueryEngine;
let QueryEngineError: typeof Engine.QueryEngineError;
let similarityCutoff: typeof Engine.similarityCutoff;
let queryEngineTool: typeof Engine.queryEngineTool;
async function load(): Promise<void> {
  ({ createQueryEngine, QueryEngineError, similarityCutoff, queryEngineTool } = await import("./query-engine.js"));
}
/** `it`, after loading the module inside the test itself. */
const it = (name: string, test: () => Promise<void>) => vitestIt(name, async () => { await load(); await test(); });

type Doc = { id?: string; pageContent: string; metadata: Record<string, unknown> };

const QUESTION = "What is the refund window?";

function docs(): Doc[] {
  return [
    { id: "shipping", pageContent: "Shipping takes five days.", metadata: { score: 0.9 } },
    { id: "refunds", pageContent: "Refunds are issued within 14 days.", metadata: { score: 0.8 } },
    { id: "cards", pageContent: "Card errors are retried once.", metadata: { score: 0.2 } },
    { pageContent: "Unscored note.", metadata: {} }
  ];
}

function retriever(list: Doc[] = docs()) {
  const queries: string[] = [];
  return { queries, invoke: async (query: string) => { queries.push(query); return list.map((doc) => ({ ...doc })); } };
}

/** Splits a reply into explicit three-character deltas. */
function pieces(text: string): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; at += 3) out.push(text.slice(at, at + 3));
  return out;
}

interface FakeOptions {
  /** The reply for each call, by 1-based call number; the last one repeats. */
  readonly replies?: readonly string[];
  readonly stream?: boolean;
  readonly decline?: boolean;
  readonly fail?: string;
}
interface Fake extends ModelProvider {
  readonly prompts: string[];
  readonly requests: ModelRequest[];
  generated: number;
  streamed: number;
}
/** A hand-written provider: `generate` answers whole, and `stream` (when asked) yields the same reply as explicit deltas. */
function fake(options: FakeOptions = {}): Fake {
  const replies = options.replies ?? ["Refunds are issued within 14 days [2]."];
  const provider: Fake & { stream?: ModelProvider["stream"] } = {
    id: "fake",
    supports: ["text"],
    prompts: [],
    requests: [],
    generated: 0,
    streamed: 0,
    generate: async (request: ModelRequest): Promise<ModelResponse> => {
      provider.generated += 1;
      provider.prompts.push(String(request.messages[0]?.content));
      provider.requests.push(request);
      if (options.fail !== undefined) throw new Error(options.fail);
      if (options.decline === true) {
        return { content: "no", decline: { kind: "classifier_refusal", providerReason: "refusal-detail" } };
      }
      return { content: replies[Math.min(provider.generated, replies.length) - 1]!, usage: { inputTokens: 3, outputTokens: 2 } };
    }
  };
  if (options.stream === true) {
    provider.stream = async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
      provider.streamed += 1;
      provider.prompts.push(String(request.messages[0]?.content));
      provider.requests.push(request);
      if (options.fail !== undefined) throw new Error(options.fail);
      const text = replies[Math.min(provider.streamed, replies.length) - 1]!;
      for (const piece of pieces(text)) yield { kind: "model.stream.delta", content: piece };
      yield { kind: "model.stream.completed", response: { content: text, usage: { inputTokens: 3, outputTokens: 2 } } };
    };
  }
  return provider;
}

async function collect(events: AsyncIterable<Engine.QueryEngineStreamEvent>): Promise<Engine.QueryEngineStreamEvent[]> {
  const out: Engine.QueryEngineStreamEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function textOf(events: readonly Engine.QueryEngineStreamEvent[], call?: number): string {
  let text = "";
  for (const event of events) if (event.type === "text" && (call === undefined || event.call === call)) text += event.text;
  return text;
}

async function failure(work: () => Promise<unknown>): Promise<InstanceType<typeof Engine.QueryEngineError>> {
  try {
    await work();
  } catch (error) {
    expect(error).toBeInstanceOf(QueryEngineError);
    return error as InstanceType<typeof Engine.QueryEngineError>;
  }
  throw new Error("expected the call to fail");
}

describe("query engine", () => {
  it("query retrieves, runs post-processors in order and answers with cited source ids", async () => {
    const order: string[] = [];
    const source = retriever();
    const first = { compress: async (list: Doc[], query: string) => { order.push(`first:${query}:${list.length}`); return list.filter((doc) => doc.id !== "shipping"); } };
    const second = { compress: async (list: Doc[], query: string) => { order.push(`second:${query}:${list.length}`); return list.slice(0, 2); } };
    const model = fake();
    const engine = createQueryEngine({ retriever: source, model, postprocessors: [first, second] });
    const response = await engine.query(QUESTION);
    expect(order).toEqual([`first:${QUESTION}:4`, `second:${QUESTION}:3`]);
    expect(source.queries).toEqual([QUESTION]);
    expect(response.sources.map((item) => item.id)).toEqual(["refunds", "cards"]);
    expect(response.sources[0]).toEqual({ id: "refunds", pageContent: "Refunds are issued within 14 days.", metadata: { score: 0.8 }, score: 0.8 });
    expect(response.answer).toBe("Refunds are issued within 14 days [2].");
    expect(response.sourceIds).toEqual(["cards"]);
    expect(response.citedDocuments).toEqual([2]);
    expect(response.calls).toBe(1);
    expect(response.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
    expect(model.prompts[0]).toContain("Card errors are retried once.");
    expect(model.prompts[0]).not.toContain("Shipping takes");
  });

  it("streamQuery yields sources, then call and text deltas, then done with the full response", async () => {
    const model = fake({ stream: true, replies: ["Refunds take 14 days [1]."] });
    const engine = createQueryEngine({ retriever: retriever([docs()[1]!]), model });
    const events = await collect(engine.streamQuery(QUESTION));
    expect(events[0]?.type).toBe("sources");
    expect(events[1]).toEqual({ type: "call", call: 1 });
    const middle = events.slice(2, -1);
    expect(middle.length).toBe(pieces("Refunds take 14 days [1].").length);
    expect(middle.every((event) => event.type === "text" && event.call === 1)).toBe(true);
    expect(middle.map((event) => (event.type === "text" ? event.text : ""))).toEqual(pieces("Refunds take 14 days [1]."));
    const last = events.at(-1);
    expect(last?.type).toBe("done");
    if (last?.type !== "done" || events[0]?.type !== "sources") throw new Error("unexpected events");
    expect(last.response.answer).toBe("Refunds take 14 days [1].");
    expect(last.response.sourceIds).toEqual(["refunds"]);
    expect(last.response.sources).toEqual(events[0].sources);
    expect(model.streamed).toBe(1);
    expect(model.generated).toBe(0);
  });

  it("streamQuery tags each model call and done answer is authoritative across refine calls", async () => {
    const model = fake({ stream: true, replies: ["First draft [1].", "Final answer [2]."] });
    const engine = createQueryEngine({ retriever: retriever([docs()[0]!, docs()[1]!]), model, mode: "refine" });
    const events = await collect(engine.streamQuery(QUESTION));
    expect(events.filter((event) => event.type === "call")).toEqual([{ type: "call", call: 1 }, { type: "call", call: 2 }]);
    expect(textOf(events, 1)).toBe("First draft [1].");
    expect(textOf(events, 2)).toBe("Final answer [2].");
    const kinds = events.map((event) => (event.type === "text" ? `text${event.call}` : event.type));
    expect(kinds.indexOf("call")).toBeLessThan(kinds.indexOf("text1"));
    expect(kinds.lastIndexOf("text1")).toBeLessThan(kinds.lastIndexOf("call"));
    const last = events.at(-1);
    if (last?.type !== "done") throw new Error("expected done");
    expect(last.response.answer).toBe("Final answer [2].");
    expect(last.response.calls).toBe(2);
  });

  it("a provider without stream yields one text event per call", async () => {
    const model = fake({ replies: ["Whole answer [1]."] });
    const engine = createQueryEngine({ retriever: retriever([docs()[1]!]), model });
    const events = await collect(engine.streamQuery(QUESTION));
    expect(events.map((event) => event.type)).toEqual(["sources", "call", "text", "done"]);
    expect(events[2]).toEqual({ type: "text", call: 1, text: "Whole answer [1]." });
    expect(model.generated).toBe(1);
  });

  it("streaming false uses generate and still yields sources, text and done", async () => {
    const model = fake({ stream: true, replies: ["Plain answer [1]."] });
    const engine = createQueryEngine({ retriever: retriever([docs()[1]!]), model, streaming: false });
    const events = await collect(engine.streamQuery(QUESTION));
    expect(events.map((event) => event.type)).toEqual(["sources", "call", "text", "done"]);
    expect(events[2]).toEqual({ type: "text", call: 1, text: "Plain answer [1]." });
    expect(model.generated).toBe(1);
    expect(model.streamed).toBe(0);
  });

  it("streamed text keeps raw citation markers while the done answer drops unknown ones", async () => {
    const model = fake({ stream: true, replies: ["Fourteen days [1] and more [7]."] });
    const engine = createQueryEngine({ retriever: retriever([docs()[1]!]), model });
    const events = await collect(engine.streamQuery(QUESTION));
    expect(textOf(events)).toBe("Fourteen days [1] and more [7].");
    const last = events.at(-1);
    if (last?.type !== "done") throw new Error("expected done");
    expect(last.response.answer).toContain("[1]");
    expect(last.response.answer).not.toContain("[7]");
    expect(last.response.unknownCitations).toBe(1);
    expect(last.response.sourceIds).toEqual(["refunds"]);
  });

  it("no retrieved documents answers empty with no model call", async () => {
    const model = fake({ stream: true });
    const engine = createQueryEngine({ retriever: retriever([]), model });
    const response = await engine.query(QUESTION);
    expect(response).toEqual({ answer: "", sources: [], sourceIds: [], citedDocuments: [], unknownCitations: 0, calls: 0, usage: {} });
    const events = await collect(engine.streamQuery(QUESTION));
    expect(events.map((event) => event.type)).toEqual(["sources", "done"]);
    expect(model.generated + model.streamed).toBe(0);
    expect(await engine.retrieve(QUESTION)).toEqual([]);
  });

  it("similarityCutoff drops sources below minScore or without a score", async () => {
    const cutoff = similarityCutoff({ minScore: 0.8 });
    const kept = await cutoff.compress(docs(), QUESTION);
    expect(kept.map((doc) => doc.id)).toEqual(["shipping", "refunds"]);
    const withText = await cutoff.compress([{ id: "a", pageContent: "x", metadata: { score: "0.99" } }, { id: "b", pageContent: "y", metadata: { score: Number.NaN } }], QUESTION);
    expect(withText).toEqual([]);
    const engine = createQueryEngine({ retriever: retriever(), model: fake(), postprocessors: [cutoff] });
    expect((await engine.retrieve(QUESTION)).map((item) => item.id)).toEqual(["shipping", "refunds"]);
    expect((await failure(async () => similarityCutoff({ minScore: Number.NaN }))).code).toBe("invalid_option");
  });

  it("maxSources cuts the retrieved list before post-processing", async () => {
    const seen: number[] = [];
    const counter = { compress: async (list: Doc[]) => { seen.push(list.length); return list; } };
    const engine = createQueryEngine({ retriever: retriever(), model: fake(), postprocessors: [counter], maxSources: 2 });
    const sources = await engine.retrieve(QUESTION);
    expect(seen).toEqual([2]);
    expect(sources.map((item) => item.id)).toEqual(["shipping", "refunds"]);
  });

  it("a post-processor that returns more than maxSources fails with postprocess_failed", async () => {
    const doubler = { compress: async (list: Doc[]) => [...list, ...list] };
    const engine = createQueryEngine({ retriever: retriever(), model: fake(), postprocessors: [doubler], maxSources: 2 });
    const error = await failure(() => engine.retrieve(QUESTION));
    expect(error.code).toBe("postprocess_failed");
    expect(error.stage).toBe("postprocess");
  });

  it("a retracted streamed draft is dropped from the done answer and from maxAnswerChars", async () => {
    const retracting: ModelProvider = {
      id: "retracting",
      supports: ["text"],
      generate: async () => ({ content: "unused" }),
      stream: async function* (): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.delta", content: "Draft A" };
        yield { kind: "model.stream.retracted" };
        yield { kind: "model.stream.delta", content: "Final B [1]." };
      }
    };
    const engine = createQueryEngine({ retriever: retriever([docs()[1]!]), model: retracting, maxAnswerChars: 12 });
    const events = await collect(engine.streamQuery(QUESTION));
    const last = events.at(-1);
    if (last?.type !== "done") throw new Error("expected done");
    expect(last.response.answer).toBe("Final B [1].");
    expect(last.response.answer).not.toContain("Draft A");
    expect(last.response.sourceIds).toEqual(["refunds"]);
  });

  it("a failed event the provider yields without throwing rejects streamQuery with model_failed", async () => {
    const failing: ModelProvider = {
      id: "failing",
      supports: ["text"],
      generate: async () => ({ content: "unused" }),
      stream: async function* (): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.delta", content: "Partial [1]" };
        yield { kind: "model.stream.failed", error: "secret-provider-text" };
      }
    };
    const engine = createQueryEngine({ retriever: retriever([docs()[1]!]), model: failing });
    const error = await failure(() => collect(engine.streamQuery(QUESTION)));
    expect(error.code).toBe("model_failed");
    expect(error.stage).toBe("synthesize");
    expect(error.message).not.toContain("secret-provider-text");
  });

  it("a failing post-processor fails with postprocess_failed and no payload", async () => {
    const bad = { compress: async () => { throw new Error("secret-document-text"); } };
    const engine = createQueryEngine({ retriever: retriever(), model: fake(), postprocessors: [bad] });
    const error = await failure(() => engine.query(QUESTION));
    expect(error.code).toBe("postprocess_failed");
    expect(error.stage).toBe("postprocess");
    expect(error.message).not.toContain("secret-document-text");
    expect(error.message).not.toContain(QUESTION);
    expect(error.cause).toBeUndefined();
    const notArray = { compress: async () => "nope" as unknown as Doc[] };
    const malformed = { compress: async () => [{ pageContent: 4, metadata: {} }] as unknown as Doc[] };
    for (const processor of [notArray, malformed]) {
      const other = createQueryEngine({ retriever: retriever(), model: fake(), postprocessors: [processor] });
      expect((await failure(() => other.query(QUESTION))).code).toBe("postprocess_failed");
    }
    const broken = createQueryEngine({ retriever: { invoke: async () => { throw new Error("secret-retriever-text"); } }, model: fake() });
    const retrieval = await failure(() => broken.query(QUESTION));
    expect(retrieval.code).toBe("retrieval_failed");
    expect(retrieval.stage).toBe("retrieve");
    expect(retrieval.message).not.toContain("secret-retriever-text");
    const wrongShape = createQueryEngine({ retriever: { invoke: async () => ({}) as unknown as Doc[] }, model: fake() });
    expect((await failure(() => wrongShape.query(QUESTION))).code).toBe("retrieval_failed");
  });

  it("model failure and decline map to typed errors without provider text", async () => {
    const failing = createQueryEngine({ retriever: retriever(), model: fake({ fail: "secret-provider-text" }) });
    const failed = await failure(() => failing.query(QUESTION));
    expect(failed.code).toBe("model_failed");
    expect(failed.stage).toBe("synthesize");
    expect(failed.message).not.toContain("secret-provider-text");
    expect(failed.cause).toBeUndefined();
    const streamFailing = createQueryEngine({ retriever: retriever(), model: fake({ fail: "secret-provider-text", stream: true }) });
    const streamed = await failure(() => collect(streamFailing.streamQuery(QUESTION)));
    expect(streamed.code).toBe("model_failed");
    expect(streamed.message).not.toContain("secret-provider-text");
    const declining = createQueryEngine({ retriever: retriever(), model: fake({ decline: true }) });
    const declined = await failure(() => declining.query(QUESTION));
    expect(declined.code).toBe("model_declined");
    expect(declined.message).not.toContain("refusal-detail");
  });

  it("an aborted signal rejects with aborted and breaking out of streamQuery aborts the run", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop-now"));
    const model = fake();
    const aborted = createQueryEngine({ retriever: retriever(), model, signal: controller.signal });
    const error = await failure(() => aborted.query(QUESTION));
    expect(error.code).toBe("aborted");
    expect(error.message).not.toContain("stop-now");
    const perCall = createQueryEngine({ retriever: retriever(), model });
    expect((await failure(() => perCall.query(QUESTION, { signal: controller.signal }))).code).toBe("aborted");
    expect((await failure(() => collect(perCall.streamQuery(QUESTION, { signal: controller.signal })))).code).toBe("aborted");
    expect(model.generated).toBe(0);

    // A provider that streams one delta and then waits for the request's signal.
    let requestSignal: AbortSignal | undefined;
    let settled = false;
    const slow: ModelProvider = {
      id: "slow",
      supports: ["text"],
      generate: async () => ({ content: "unused" }),
      stream: async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        requestSignal = request.signal;
        yield { kind: "model.stream.delta", content: "first" };
        try {
          await new Promise<void>((_resolve, reject) => {
            request.signal?.addEventListener("abort", () => reject(new Error("stream stopped")), { once: true });
          });
        } finally {
          settled = true;
        }
      }
    };
    const engine = createQueryEngine({ retriever: retriever([docs()[1]!]), model: slow });
    for await (const event of engine.streamQuery(QUESTION)) {
      if (event.type === "text") break;
    }
    expect(requestSignal?.aborted).toBe(true);
    expect(settled).toBe(true);
  });

  it("stops at maxCalls with max_calls and past maxAnswerChars with answer_too_large", async () => {
    const refining = createQueryEngine({ retriever: retriever([docs()[0]!, docs()[1]!, docs()[2]!]), model: fake({ replies: ["a [1]"] }), mode: "refine", maxCalls: 2 });
    const calls = await failure(() => refining.query(QUESTION));
    expect(calls.code).toBe("max_calls");
    expect(calls.stage).toBe("synthesize");
    const long = "x".repeat(60);
    const streaming = createQueryEngine({ retriever: retriever([docs()[1]!]), model: fake({ stream: true, replies: [long] }), maxAnswerChars: 10 });
    const streamed = await failure(() => collect(streaming.streamQuery(QUESTION)));
    expect(streamed.code).toBe("answer_too_large");
    const whole = createQueryEngine({ retriever: retriever([docs()[1]!]), model: fake({ replies: [long] }), maxAnswerChars: 10 });
    expect((await failure(() => whole.query(QUESTION))).code).toBe("answer_too_large");
    const fits = createQueryEngine({ retriever: retriever([docs()[1]!]), model: fake({ replies: [long] }), maxAnswerChars: 60 });
    expect((await fits.query(QUESTION)).answer).toBe(long);
  });

  it("a non-boolean streaming or citations throws invalid_option", async () => {
    const base = { retriever: retriever(), model: fake() };
    for (const bad of [{ streaming: "yes" }, { streaming: 1 }, { citations: "no" }, { citations: null }, { maxSources: 0 }, { maxCalls: 1.5 }, { postprocessors: "x" }, { mode: "nope" }]) {
      let thrown: unknown;
      try {
        createQueryEngine({ ...base, ...bad } as unknown as Engine.QueryEngineOptions);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(QueryEngineError);
      expect((thrown as InstanceType<typeof Engine.QueryEngineError>).code).toBe("invalid_option");
    }
    const engine = createQueryEngine(base);
    for (const question of ["", "   ", 7 as unknown as string, "q".repeat(100_001)]) {
      expect((await failure(() => engine.query(question))).code).toBe("invalid_question");
    }
    expect((await failure(() => collect(engine.streamQuery("")))).code).toBe("invalid_question");
  });

  it("ignores options inherited from an Object.create base", async () => {
    const inheritedOnly = Object.create({ retriever: retriever(), model: fake() }) as Engine.QueryEngineOptions;
    let thrown: unknown;
    try {
      createQueryEngine(inheritedOnly);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(QueryEngineError);
    expect((thrown as InstanceType<typeof Engine.QueryEngineError>).code).toBe("invalid_option");

    const options = Object.create({ maxSources: 1, streaming: "yes", citations: false, postprocessors: [similarityCutoff({ minScore: 5 })] }) as Record<string, unknown>;
    options["retriever"] = retriever();
    options["model"] = fake({ replies: ["Answer [2]."] });
    const engine = createQueryEngine(options as unknown as Engine.QueryEngineOptions);
    const response = await engine.query(QUESTION);
    expect(response.sources.length).toBe(4);
    expect(response.answer).toBe("Answer [2].");
    expect(response.sourceIds).toEqual(["refunds"]);
  });

  it("queryEngineTool is read-only and returns the answer and source ids", async () => {
    const model = fake({ replies: ["Fourteen days [1]."] });
    const engine = createQueryEngine({ retriever: retriever([docs()[1]!]), model });
    const tool = queryEngineTool(engine);
    expect(tool.name).toBe("query_engine");
    expect(tool.description.length).toBeGreaterThan(0);
    expect(tool.annotations).toMatchObject({ readOnly: true, destructive: false });
    expect(tool.inputSchema).toMatchObject({ type: "object", required: ["question"] });
    const controller = new AbortController();
    const output = await tool.execute({ question: QUESTION }, { signal: controller.signal } as unknown as ToolExecutionContext);
    expect(output).toEqual({ answer: "Fourteen days [1].", sourceIds: ["refunds"] });
    expect(model.requests[0]?.signal).toBeDefined();
    const named = queryEngineTool(engine, { name: "ask_docs", description: "Ask the docs." });
    expect(named.name).toBe("ask_docs");
    expect(named.description).toBe("Ask the docs.");
    for (const name of ["", "has space", "a".repeat(65), "dot.name"]) {
      expect(() => queryEngineTool(engine, { name })).toThrow(QueryEngineError);
    }
    expect(() => queryEngineTool(engine, { description: "" })).toThrow(QueryEngineError);
    const bad = await failure(async () => tool.execute({ question: 3 } as unknown as { question: string }, {} as ToolExecutionContext));
    expect(bad.code).toBe("invalid_question");
  });
});
