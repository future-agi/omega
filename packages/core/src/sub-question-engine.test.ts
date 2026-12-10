import { describe, expect, it as vitestIt } from "vitest";
import type * as Engine from "./sub-question-engine.js";
import type { SubQuestionEngineOptions, SubQuestionSource } from "./sub-question-engine.js";
import { functionModel, type ScriptedTurnFunction } from "./testing/scripted-model.js";
import { asRetriever, InMemoryVectorStore, type Doc } from "./vector-store.js";

// Loaded before the tests rather than imported statically, so a missing or broken module fails each test by name.
let createSubQuestionEngine: typeof Engine.createSubQuestionEngine;
let SubQuestionEngineError: typeof Engine.SubQuestionEngineError;
let SUB_QUESTION_ENGINE_LIMITS: typeof Engine.SUB_QUESTION_ENGINE_LIMITS;
async function load(): Promise<void> {
  ({ createSubQuestionEngine, SubQuestionEngineError, SUB_QUESTION_ENGINE_LIMITS } = await import("./sub-question-engine.js"));
}
/** `it`, after loading the module inside the test itself. */
const it = (name: string, test: () => Promise<void>) => vitestIt(name, async () => { await load(); await test(); });

// A bag-of-words embedder over a fixed vocabulary, so the in-memory stores retrieve by keyword.
const VOCABULARY = ["revenue", "guidance", "q3", "2025", "2024", "growth", "margin", "headcount"];
const embedder = {
  dimensions: VOCABULARY.length,
  embedBatch: async (texts: readonly string[]) => texts.map((text) => {
    const words = text.toLowerCase().split(/[^a-z0-9]+/);
    return VOCABULARY.map((word) => words.filter((item) => item === word).length);
  })
};

async function store(docs: Doc[]) {
  const vectors = new InMemoryVectorStore({ embedder });
  await vectors.addDocuments(docs);
  return asRetriever(vectors, { k: 1 });
}

async function reports(): Promise<SubQuestionSource[]> {
  return [
    {
      name: "report-2025",
      description: "The 2025 annual report",
      retriever: await store([
        { id: "r25-revenue", pageContent: "Q3 revenue in 2025 was 12 million.", metadata: {} },
        { id: "r25-headcount", pageContent: "Headcount 2025 was 80.", metadata: {} }
      ])
    },
    {
      name: "guidance-2024",
      description: "The 2024 guidance letter",
      retriever: await store([
        { id: "g24-revenue", pageContent: "Guidance for Q3 revenue was 10 million.", metadata: {} },
        { id: "g24-margin", pageContent: "Margin guidance 2024 was 20 percent.", metadata: {} }
      ])
    }
  ];
}

const QUESTION = "How did Q3 revenue in the 2025 report compare with the 2024 guidance?";
const PLAN = JSON.stringify([
  { source: "report-2025", question: "What was Q3 revenue in 2025?" },
  { source: "guidance-2024", question: "What was the Q3 revenue guidance?" }
]);

const kind = (prompt: string) =>
  prompt.startsWith("Split the question") ? "plan" : prompt.startsWith("Answers to sub-questions") ? "final" : prompt.startsWith("Context information") ? "sub" : "other";
const text = (request: Parameters<ScriptedTurnFunction>[0]) => String(request.messages[0]?.content);

/** Plans with `plan`, answers each sub-question by citing [1], and answers the final with `final`. */
function model(plan: string = PLAN, final = "Revenue beat guidance [1][2].", extra: Partial<Record<"sub", (prompt: string) => string>> = {}) {
  return functionModel({
    respond: (request) => {
      const prompt = text(request);
      const step = kind(prompt);
      if (step === "plan") return { content: plan, usage: { inputTokens: 10, outputTokens: 5 } };
      if (step === "final") return { content: final, usage: { inputTokens: 7, outputTokens: 3 } };
      if (extra.sub !== undefined) return extra.sub(prompt);
      return { content: prompt.includes("12 million") ? "It was 12 million [1]." : "It was 10 million [1].", usage: { inputTokens: 1 } };
    }
  });
}

async function engine(provider: ReturnType<typeof functionModel>, extra: Partial<SubQuestionEngineOptions> = {}) {
  return createSubQuestionEngine({ sources: await reports(), model: provider, ...extra });
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("createSubQuestionEngine planning", () => {
  it("plans with one call that lists every source by name and description", async () => {
    const provider = model();
    await (await engine(provider)).ask(QUESTION);
    const plan = text(provider.requests[0]!);
    expect(kind(plan)).toBe("plan");
    expect(plan).toContain("- \"report-2025\": The 2025 annual report");
    expect(plan).toContain("- \"guidance-2024\": The 2024 guidance letter");
    expect(plan).toContain("at most 4 sub-questions");
    expect(plan).toContain(`Question: ${QUESTION}`);
  });

  it("drops and counts sub-questions that name an unknown source, repeat one, or exceed maxSubQuestions", async () => {
    const plan = JSON.stringify([
      { source: "report-2025", question: "What was Q3 revenue in 2025?" },
      { source: "press", question: "What did the press say?" },
      { source: "report-2025", question: " What was Q3 revenue in 2025? " },
      { source: "guidance-2024", question: "What was the Q3 revenue guidance?" },
      { source: "guidance-2024", question: "What was margin guidance?" }
    ]);
    const result = await (await engine(model(plan), { maxSubQuestions: 2 })).ask(QUESTION);
    expect(result.subQuestions.map((item) => [item.source, item.question])).toEqual([
      ["report-2025", "What was Q3 revenue in 2025?"],
      ["guidance-2024", "What was the Q3 revenue guidance?"]
    ]);
    expect(result.dropped).toEqual({ unknownSource: 1, duplicate: 1, overLimit: 1 });
  });

  it("accepts a plan in a fenced JSON block", async () => {
    const result = await (await engine(model("```json\n" + PLAN + "\n```"))).ask(QUESTION);
    expect(result.subQuestions).toHaveLength(2);
  });

  it("refuses a malformed plan with invalid_plan", async () => {
    const replies = [
      "not json",
      "{\"source\": \"report-2025\", \"question\": \"q\"}",
      JSON.stringify([{ source: "report-2025", question: "q", extra: 1 }]),
      JSON.stringify([{ source: "report-2025", question: "" }]),
      JSON.stringify([{ source: "report-2025", question: 7 }]),
      JSON.stringify(["report-2025"]),
      JSON.stringify([{ source: "report-2025", question: "x".repeat(SUB_QUESTION_ENGINE_LIMITS.subQuestion + 1) }]),
      `[${" ".repeat(SUB_QUESTION_ENGINE_LIMITS.planReply)}]`
    ];
    for (const reply of replies) {
      const provider = model(reply);
      const error = await rejection((await engine(provider)).ask(QUESTION));
      expect(error).toBeInstanceOf(SubQuestionEngineError);
      expect((error as Engine.SubQuestionEngineError).code).toBe("invalid_plan");
      expect(provider.requests).toHaveLength(1);
    }
  });

  it("refuses a plan that names no configured source with no_sub_questions", async () => {
    const error = await rejection((await engine(model(JSON.stringify([{ source: "press", question: "q" }])))).ask(QUESTION));
    expect(error).toMatchObject({ name: "SubQuestionEngineError", code: "no_sub_questions" });
  });
});

describe("createSubQuestionEngine answers", () => {
  it("answers each sub-question from its own source, with citations mapped to that source's documents", async () => {
    const provider = model();
    const result = await (await engine(provider)).ask(QUESTION);
    expect(result.subQuestions).toEqual([
      { source: "report-2025", question: "What was Q3 revenue in 2025?", answer: "It was 12 million [1].", sourceIds: ["r25-revenue"] },
      { source: "guidance-2024", question: "What was the Q3 revenue guidance?", answer: "It was 10 million [1].", sourceIds: ["g24-revenue"] }
    ]);
    const subPrompts = provider.requests.map(text).filter((prompt) => kind(prompt) === "sub");
    expect(subPrompts).toHaveLength(2);
    expect(subPrompts.find((prompt) => prompt.includes("12 million"))).not.toContain("10 million");
    expect(subPrompts.find((prompt) => prompt.includes("Query: What was Q3 revenue in 2025?"))).toContain("[1] Q3 revenue in 2025 was 12 million.");
  });

  it("carries the final answer's citations through the sub-answers to the document ids", async () => {
    const provider = model(PLAN, "Guidance was 10 million [2].");
    const result = await (await engine(provider)).ask(QUESTION);
    expect(result).toMatchObject({ answer: "Guidance was 10 million [2].", citedSubQuestions: [2], sourceIds: ["g24-revenue"], calls: 4 });
    const final = provider.requests.map(text).find((prompt) => kind(prompt) === "final")!;
    // The sub-answers are numbered for the final call, without their own document citation numbers.
    expect(final).toContain("[1] Sub-question (source \"report-2025\"): What was Q3 revenue in 2025?\nAnswer: It was 12 million.");
    expect(final).toContain("[2] Sub-question (source \"guidance-2024\"): What was the Q3 revenue guidance?\nAnswer: It was 10 million.");
    expect(final).toContain(`Query: ${QUESTION}`);
  });

  it("collects the document ids of every cited sub-answer in order of first citation, and drops unknown numbers", async () => {
    const result = await (await engine(model(PLAN, "Beat it [2][1][7]."))).ask(QUESTION);
    expect(result.answer).toBe("Beat it [2][1].");
    expect(result.citedSubQuestions).toEqual([2, 1]);
    expect(result.sourceIds).toEqual(["g24-revenue", "r25-revenue"]);
  });

  it("gives a sub-question with no retrieved documents an empty answer and makes no call for it", async () => {
    const sources = await reports();
    const empty: SubQuestionSource = { name: "empty", description: "Nothing", retriever: { invoke: async () => [] } };
    const plan = JSON.stringify([{ source: "empty", question: "Anything?" }, { source: "report-2025", question: "What was Q3 revenue in 2025?" }]);
    const provider = model(plan, "Only [2].");
    const result = await createSubQuestionEngine({ sources: [...sources, empty], model: provider }).ask(QUESTION);
    expect(result.subQuestions[0]).toEqual({ source: "empty", question: "Anything?", answer: "", sourceIds: [] });
    expect(result.calls).toBe(3);
    const final = provider.requests.map(text).find((prompt) => kind(prompt) === "final")!;
    expect(final).toContain("[1] Sub-question (source \"empty\"): Anything?\nAnswer: No documents were found.");
    expect(final).toContain("[2] Sub-question (source \"report-2025\"): What was Q3 revenue in 2025?\nAnswer: It was 12 million.");
    expect(result).toMatchObject({ answer: "Only [2].", citedSubQuestions: [2], sourceIds: ["r25-revenue"] });
  });

  it("tells the final call a source had documents but gave no answer, not that it had none", async () => {
    const plan = JSON.stringify([{ source: "report-2025", question: "What was Q3 revenue in 2025?" }, { source: "guidance-2024", question: "What was the Q3 revenue guidance?" }]);
    const provider = model(plan, "Guidance only [2].", { sub: (prompt) => ({ content: prompt.includes("12 million") ? "   " : "It was 10 million [1].", usage: { inputTokens: 1 } }) });
    const result = await (await engine(provider)).ask(QUESTION);
    const final = provider.requests.map(text).find((prompt) => kind(prompt) === "final")!;
    expect(final).toContain("[1] Sub-question (source \"report-2025\"): What was Q3 revenue in 2025?\nAnswer: The source had documents but gave no answer.");
    expect(final).not.toContain("No documents were found.");
    expect(final).toContain("[2] Sub-question (source \"guidance-2024\"): What was the Q3 revenue guidance?\nAnswer: It was 10 million.");
    expect(result).toMatchObject({ calls: 4, citedSubQuestions: [2], sourceIds: ["g24-revenue"] });
    expect(result.subQuestions[0]).toMatchObject({ source: "report-2025", answer: "   " });
  });

  it("lists a document id once when two cited sub-answers rest on the same document", async () => {
    const shared = { id: "shared", pageContent: "Q3 revenue was 12 million.", metadata: {} };
    const sources: SubQuestionSource[] = [
      { name: "a", description: "A", retriever: { invoke: async () => [shared] } },
      { name: "b", description: "B", retriever: { invoke: async () => [shared, { id: "extra", pageContent: "Q3 revenue note.", metadata: {} }] } }
    ];
    const plan = JSON.stringify([{ source: "a", question: "q1" }, { source: "b", question: "q2" }]);
    const provider = model(plan, "Both agree [1][2].", { sub: (prompt) => ({ content: prompt.includes("Query: q2") ? "Yes [1][2]." : "Yes [1].", usage: { inputTokens: 1 } }) });
    const result = await createSubQuestionEngine({ sources, model: provider }).ask(QUESTION);
    expect(result.subQuestions.map((item) => item.sourceIds)).toEqual([["shared"], ["shared", "extra"]]);
    expect(result.citedSubQuestions).toEqual([1, 2]);
    expect(result.sourceIds).toEqual(["shared", "extra"]);
  });

  it("sums usage over the planning, sub-answer and final calls", async () => {
    const result = await (await engine(model())).ask(QUESTION);
    expect(result.usage).toEqual({ inputTokens: 19, outputTokens: 8 });
  });
});

describe("createSubQuestionEngine concurrency, budget and cancellation", () => {
  async function gated(count: number, concurrency?: number) {
    const gates = Array.from({ length: count }, () => deferred<Doc[]>());
    let inFlight = 0;
    let peak = 0;
    const started: number[] = [];
    const sources: SubQuestionSource[] = gates.map((gate, index) => ({
      name: `s${index}`,
      description: `source ${index}`,
      retriever: {
        invoke: async () => {
          started.push(index);
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          try {
            return await gate.promise;
          } finally {
            inFlight -= 1;
          }
        }
      }
    }));
    const plan = JSON.stringify(gates.map((_gate, index) => ({ source: `s${index}`, question: `q${index}` })));
    const provider = model(plan, "Done [1].", { sub: () => "ok [1]" });
    const run = createSubQuestionEngine({ sources, model: provider, maxSubQuestions: 8, ...(concurrency === undefined ? {} : { concurrency }) }).ask("question");
    return { gates, started, run, peak: () => peak };
  }

  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("answers at most two sub-questions at once by default", async () => {
    const { gates, started, run, peak } = await gated(4);
    await tick();
    expect(started).toEqual([0, 1]);
    for (const [index, gate] of gates.entries()) {
      gate.resolve([{ id: `d${index}`, pageContent: `doc ${index}`, metadata: {} }]);
      await tick();
    }
    const result = await run;
    expect(peak()).toBe(2);
    expect(started).toEqual([0, 1, 2, 3]);
    expect(result.subQuestions.map((item) => item.sourceIds)).toEqual([["d0"], ["d1"], ["d2"], ["d3"]]);
  });

  it("honours a concurrency of one", async () => {
    const { gates, run, peak } = await gated(3, 1);
    for (const gate of gates) {
      gate.resolve([]);
      await tick();
    }
    await run;
    expect(peak()).toBe(1);
  });

  it("holds planning, every sub-answer and the final answer to one maxCalls budget", async () => {
    const enough = model();
    expect((await (await engine(enough, { maxCalls: 4 })).ask(QUESTION)).calls).toBe(4);
    const provider = model();
    const error = await rejection((await engine(provider, { maxCalls: 3 })).ask(QUESTION));
    expect(error).toMatchObject({ name: "SubQuestionEngineError", code: "max_calls_exceeded" });
    expect(provider.requests).toHaveLength(3);
    const planOnly = model();
    const sub = await rejection((await engine(planOnly, { maxCalls: 1, concurrency: 1 })).ask(QUESTION));
    expect(sub).toMatchObject({ code: "max_calls_exceeded" });
    expect(planOnly.requests).toHaveLength(1);
  });

  it("rejects with the abort reason and starts no call after the signal aborts", async () => {
    const controller = new AbortController();
    const gate = deferred<Doc[]>();
    const sources: SubQuestionSource[] = [{ name: "slow", description: "Slow", retriever: { invoke: () => gate.promise } }];
    const provider = model(JSON.stringify([{ source: "slow", question: "q" }]));
    const run = createSubQuestionEngine({ sources, model: provider, signal: controller.signal }).ask(QUESTION);
    await tick();
    const reason = new Error("stop");
    controller.abort(reason);
    expect(await rejection(run)).toBe(reason);
    gate.resolve([{ id: "late", pageContent: "late", metadata: {} }]);
    await tick();
    expect(provider.requests).toHaveLength(1);

    const pre = model();
    const aborted = AbortSignal.abort(new Error("early"));
    expect(await rejection((await engine(pre)).ask(QUESTION, { signal: aborted }))).toMatchObject({ message: "early" });
    expect(pre.requests).toHaveLength(0);
  });

  it("cancels the other sub-questions when one fails, and names the failed one by number", async () => {
    const gate = deferred<Doc[]>();
    const sources: SubQuestionSource[] = [
      { name: "slow", description: "Slow", retriever: { invoke: () => gate.promise } },
      { name: "broken", description: "Broken", retriever: { invoke: async () => { throw new Error("index offline"); } } }
    ];
    const provider = model(JSON.stringify([{ source: "slow", question: "q1" }, { source: "broken", question: "q2" }]));
    const error = await rejection(createSubQuestionEngine({ sources, model: provider, concurrency: 2 }).ask(QUESTION));
    expect(error).toMatchObject({ name: "SubQuestionEngineError", code: "retrieval_failed", subQuestion: 2 });
    expect((error as Error).cause).toMatchObject({ message: "index offline" });
    gate.resolve([{ id: "late", pageContent: "late", metadata: {} }]);
    await tick();
    expect(provider.requests).toHaveLength(1);
  });
});

describe("createSubQuestionEngine errors", () => {
  const SECRET = "Account 4111-1111 secret question";

  it("keeps the question, plan and answers out of every error message", async () => {
    const failures: [ReturnType<typeof functionModel>, string][] = [
      [functionModel({ respond: () => { throw new Error("provider down"); } }), "model_failed"],
      [functionModel({ respond: () => ({ content: "", decline: { reason: "policy" } }) as never }), "model_declined"],
      [model(`${SECRET} not json`), "invalid_plan"],
      [model(JSON.stringify([{ source: "press", question: SECRET }])), "no_sub_questions"],
      [model(PLAN, "x", { sub: () => { throw new Error(SECRET); } }), "synthesis_failed"]
    ];
    for (const [provider, code] of failures) {
      const error = await rejection((await engine(provider)).ask(SECRET));
      expect(error).toBeInstanceOf(SubQuestionEngineError);
      expect((error as Engine.SubQuestionEngineError).code).toBe(code);
      expect((error as Error).message).not.toContain("4111");
      expect((error as Error).message).not.toContain("secret");
    }
  });

  it("names a failed sub-answer by number, with the synthesis error as the cause", async () => {
    const error = await rejection((await engine(model(PLAN, "x", { sub: () => { throw new Error("boom"); } }), { concurrency: 1 })).ask(QUESTION));
    expect(error).toMatchObject({ code: "synthesis_failed", subQuestion: 1 });
    expect((error as Error).cause).toMatchObject({ name: "ResponseSynthesisError", code: "model_failed" });
  });

  it("refuses a retriever result that is not documents with retrieval_failed", async () => {
    const sources: SubQuestionSource[] = [{ name: "odd", description: "Odd", retriever: { invoke: async () => [{ text: "no pageContent" }] as never } }];
    const error = await rejection(createSubQuestionEngine({ sources, model: model(JSON.stringify([{ source: "odd", question: "q" }])) }).ask(QUESTION));
    expect(error).toMatchObject({ code: "retrieval_failed", subQuestion: 1 });
  });

  it("refuses an empty or oversized question with invalid_question and makes no call", async () => {
    const provider = model();
    const ask = (await engine(provider)).ask;
    for (const question of ["", "   ", "x".repeat(SUB_QUESTION_ENGINE_LIMITS.question + 1), 7 as never]) {
      expect(await rejection(ask(question))).toMatchObject({ code: "invalid_question" });
    }
    expect(provider.requests).toHaveLength(0);
  });

  it("refuses bad options with invalid_options", async () => {
    const sources = await reports();
    const provider = model();
    const bad: unknown[] = [
      { sources: [], model: provider },
      { sources: [sources[0], { ...sources[1], name: "report-2025" }], model: provider },
      { sources: [{ ...sources[0], name: "" }], model: provider },
      { sources: [{ ...sources[0], retriever: {} }], model: provider },
      { sources, model: {} },
      { sources, model: provider, maxSubQuestions: 9 },
      { sources, model: provider, maxSubQuestions: 0 },
      { sources, model: provider, concurrency: 9 },
      { sources, model: provider, maxCalls: 0 },
      { sources, model: provider, synthesis: { mode: "fast" } },
      { sources, model: provider, synthesis: { maxInputTokens: 0 } },
      { sources, model: provider, signal: {} },
      Object.defineProperty({ model: provider }, "sources", { get: () => sources, enumerable: true })
    ];
    for (const options of bad) {
      let caught: unknown;
      try {
        createSubQuestionEngine(options as SubQuestionEngineOptions);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ name: "SubQuestionEngineError", code: "invalid_options" });
    }
  });
});
