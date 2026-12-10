import { describe, expect, it as vitestIt } from "vitest";
import type * as Engine from "./self-correcting-query-engine.js";
import type { QueryEngine, QueryEngineResponse, QueryEngineSource } from "./query-engine.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Loaded before the tests rather than imported statically, so a missing or broken module fails each test by name.
let createSelfCorrectingQueryEngine: typeof Engine.createSelfCorrectingQueryEngine;
let SelfCorrectingQueryEngineError: typeof Engine.SelfCorrectingQueryEngineError;
async function load(): Promise<void> {
  ({ createSelfCorrectingQueryEngine, SelfCorrectingQueryEngineError } = await import("./self-correcting-query-engine.js"));
}
/** `it`, after loading the module inside the test itself. */
const it = (name: string, test: () => Promise<void>) => vitestIt(name, async () => { await load(); await test(); });

const QUESTION = "What is the refund window?";
const REFUNDS: QueryEngineSource = { id: "refunds", pageContent: "Refunds are issued within 14 days.", metadata: {} };
const SHIPPING: QueryEngineSource = { id: "shipping", pageContent: "Shipping takes five days.", metadata: {} };

function response(answer: string, sources: readonly QueryEngineSource[] = [REFUNDS, SHIPPING]): QueryEngineResponse {
  return { answer, sources: [...sources], sourceIds: [], citedDocuments: [], unknownCitations: 0, calls: 1, usage: { inputTokens: 10, outputTokens: 5 } };
}

/** A hand-written engine: records each query and returns the scripted responses in order; the last one repeats. */
function fakeEngine(script: readonly QueryEngineResponse[]): QueryEngine & { readonly queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    query: async (question: string) => {
      queries.push(question);
      return script[Math.min(queries.length, script.length) - 1]!;
    },
    streamQuery: () => { throw new Error("not used"); },
    retrieve: async () => []
  };
}

interface FakeOptions {
  /** Replies to rewrite calls, in order; the last one repeats. */
  readonly rewrites?: readonly string[];
  /** Replies to synthesis calls, in order; the last one repeats. */
  readonly syntheses?: readonly string[];
}
interface Fake extends ModelProvider {
  readonly prompts: string[];
  readonly rewritePrompts: string[];
  readonly synthesisPrompts: string[];
}
const USAGE = { inputTokens: 3, outputTokens: 2 };

/**
 * A provider that plays the judge, the rewriter and the synthesizer, told apart by the prompt's opening. Its judge
 * splits an answer into sentences and supports a claim when a context holds it word for word.
 */
function fake(options: FakeOptions = {}): Fake {
  const rewrites = options.rewrites ?? ["refund window in days"];
  const syntheses = options.syntheses ?? ["Refunds are issued within 14 days [1]."];
  const provider: Fake = {
    id: "fake",
    supports: ["text"],
    prompts: [],
    rewritePrompts: [],
    synthesisPrompts: [],
    generate: async (request: ModelRequest): Promise<ModelResponse> => {
      const prompt = String(request.messages[0]?.content);
      provider.prompts.push(prompt);
      if (prompt.startsWith("Break the answer into short")) {
        const answer = prompt.slice(prompt.indexOf("Answer:\n") + "Answer:\n".length).replace(/\s*\[\d+\]/gu, "");
        const claims = answer.split(".").map((part) => part.trim()).filter((part) => part !== "").map((part) => `${part}.`);
        return { content: JSON.stringify({ claims }), usage: USAGE };
      }
      if (prompt.startsWith("For each numbered claim")) {
        const claimsPart = prompt.slice(prompt.indexOf("Claims:\n") + 8, prompt.indexOf("\n\nContexts:\n"));
        const contexts = prompt.slice(prompt.indexOf("Contexts:\n") + 10);
        const verdicts = claimsPart.split("\n").map((line, index) => {
          const claim = line.replace(/^\[\d+\] /u, "");
          const at = contexts.split("\n").findIndex((context) => context.includes(claim));
          return { claim: index, supported: at >= 0, context: at >= 0 ? at : null };
        });
        return { content: JSON.stringify({ verdicts }), usage: USAGE };
      }
      if (prompt.startsWith("Context information is below")) {
        provider.synthesisPrompts.push(prompt);
        return { content: syntheses[Math.min(provider.synthesisPrompts.length, syntheses.length) - 1]!, usage: USAGE };
      }
      provider.rewritePrompts.push(prompt);
      return { content: rewrites[Math.min(provider.rewritePrompts.length, rewrites.length) - 1]!, usage: USAGE };
    }
  };
  return provider;
}

async function failure(work: () => Promise<unknown> | unknown): Promise<InstanceType<typeof Engine.SelfCorrectingQueryEngineError>> {
  try {
    await work();
  } catch (error) {
    expect(error).toBeInstanceOf(SelfCorrectingQueryEngineError);
    return error as InstanceType<typeof Engine.SelfCorrectingQueryEngineError>;
  }
  throw new Error("expected the call to fail");
}

describe("self-correcting query engine", () => {
  it("passing first answer makes no retry", async () => {
    const engine = fakeEngine([response("Refunds are issued within 14 days.")]);
    const model = fake();
    const result = await createSelfCorrectingQueryEngine({ engine, model }).query(QUESTION);
    expect(engine.queries).toEqual([QUESTION]);
    expect(result.pass).toBe(true);
    expect(result.attempts).toEqual([{ query: QUESTION, pass: true }]);
    expect(result.answer).toBe("Refunds are issued within 14 days.");
    expect(model.rewritePrompts).toEqual([]);
    expect(result.calls).toBe(3);
    expect(result.usage).toEqual({ inputTokens: 16, outputTokens: 9 });
  });

  it("rewrite strategy issues new query from feedback", async () => {
    const engine = fakeEngine([response("Orders ship by drone."), response("Refunds are issued within 14 days.")]);
    const model = fake({ rewrites: ["  refund window in days  "] });
    const result = await createSelfCorrectingQueryEngine({ engine, model, strategy: "rewrite" }).query(QUESTION);
    expect(engine.queries).toEqual([QUESTION, "refund window in days"]);
    expect(model.rewritePrompts).toHaveLength(1);
    expect(model.rewritePrompts[0]).toContain(QUESTION);
    expect(model.rewritePrompts[0]).toContain("Orders ship by drone");
    expect(result.pass).toBe(true);
    expect(result.attempts).toEqual([
      { query: QUESTION, pass: false, feedbackCode: "unsupported_claims" },
      { query: "refund window in days", pass: true }
    ]);
  });

  it("guideline strategy puts guidelines in the rewrite prompt", async () => {
    const engine = fakeEngine([response("Vague."), response("Refunds are issued within 14 days.")]);
    const model = fake();
    const guidelines = "Ask about the refund policy, not about shipping.";
    const result = await createSelfCorrectingQueryEngine({
      engine,
      model,
      strategy: "guideline",
      guidelines,
      evaluate: async (_question, answered) => ({ pass: answered.answer.includes("14 days"), feedback: "Too vague." })
    }).query(QUESTION);
    expect(model.rewritePrompts).toHaveLength(1);
    expect(model.rewritePrompts[0]).toContain("Guidelines:");
    expect(model.rewritePrompts[0]).toContain(guidelines);
    expect(model.rewritePrompts[0]).toContain("Too vague.");
    expect(engine.queries).toEqual([QUESTION, "refund window in days"]);
    expect(result.pass).toBe(true);
  });

  it("drop_sources removes the unsupported source and re-synthesizes", async () => {
    const engine = fakeEngine([response("Refunds are issued within 14 days. Orders ship by drone.")]);
    const model = fake({ syntheses: ["Refunds are issued within 14 days [1]."] });
    const result = await createSelfCorrectingQueryEngine({ engine, model, strategy: "drop_sources" }).query(QUESTION);
    expect(engine.queries).toEqual([QUESTION]);
    expect(result.sources.map((source) => source.id)).toEqual(["refunds"]);
    expect(model.synthesisPrompts).toHaveLength(1);
    expect(model.synthesisPrompts[0]).toContain("Refunds are issued within 14 days.");
    expect(model.synthesisPrompts[0]).not.toContain("Shipping takes five days.");
    expect(model.synthesisPrompts[0]).toContain(QUESTION);
    expect(result.answer).toBe("Refunds are issued within 14 days [1].");
    expect(result.pass).toBe(true);
    expect(result.attempts.map((attempt) => attempt.query)).toEqual([QUESTION, QUESTION]);
  });

  it("maxRetries reached returns pass false with attempts", async () => {
    const engine = fakeEngine([response("No.")]);
    const model = fake({ rewrites: ["second query", "third query"] });
    const result = await createSelfCorrectingQueryEngine({
      engine,
      model,
      maxRetries: 2,
      evaluate: async () => ({ pass: false, feedback: "Not good enough." })
    }).query(QUESTION);
    expect(engine.queries).toEqual([QUESTION, "second query", "third query"]);
    expect(result.pass).toBe(false);
    expect(result.attempts).toHaveLength(3);
    expect(result.attempts.every((attempt) => !attempt.pass)).toBe(true);
    expect(result.attempts.every((attempt) => attempt.feedbackCode === "rejected")).toBe(true);
    expect(result.answer).toBe("No.");
  });

  it("attempt records hold no answer text", async () => {
    const engine = fakeEngine([response("SECRET-ANSWER-TEXT")]);
    const model = fake();
    const result = await createSelfCorrectingQueryEngine({
      engine,
      model,
      maxRetries: 1,
      evaluate: async () => ({ pass: false, feedback: "SECRET-FEEDBACK-TEXT" })
    }).query(QUESTION);
    const text = JSON.stringify(result.attempts);
    expect(result.attempts).toHaveLength(2);
    expect(text).not.toContain("SECRET-ANSWER-TEXT");
    expect(text).not.toContain("SECRET-FEEDBACK-TEXT");
  });

  it("abort during retry rejects aborted", async () => {
    const controller = new AbortController();
    const engine = fakeEngine([response("No.")]);
    const model = fake();
    const query = createSelfCorrectingQueryEngine({
      engine,
      model,
      signal: controller.signal,
      evaluate: async () => {
        controller.abort();
        return { pass: false, feedback: "Try again." };
      }
    }).query(QUESTION);
    const error = await failure(() => query);
    expect(error.code).toBe("aborted");
    expect(engine.queries).toEqual([QUESTION]);
  });

  it("faithfulness judges at most 100 source texts", async () => {
    const many: QueryEngineSource[] = [REFUNDS];
    for (let i = 1; i < 100; i++) many.push({ id: `filler-${i}`, pageContent: `Filler page ${i}.`, metadata: {} });
    many.push({ id: "past-cap", pageContent: "PAST-CAP-SOURCE-TEXT", metadata: {} });
    const engine = fakeEngine([response("Refunds are issued within 14 days.", many)]);
    const model = fake();
    const result = await createSelfCorrectingQueryEngine({ engine, model }).query(QUESTION);
    expect(result.pass).toBe(true);
    const judgePrompts = model.prompts.filter((prompt) => prompt.startsWith("For each numbered claim"));
    expect(judgePrompts).toHaveLength(1);
    expect(judgePrompts[0]).toContain("Filler page 99.");
    expect(judgePrompts[0]).not.toContain("PAST-CAP-SOURCE-TEXT");
  });

  it("custom evaluator gets a copy of the sources", async () => {
    const engine = fakeEngine([response("Refunds are issued within 14 days.")]);
    const result = await createSelfCorrectingQueryEngine({
      engine,
      model: fake(),
      evaluate: async (_question, answered) => {
        answered.sources.splice(0);
        return { pass: true };
      }
    }).query(QUESTION);
    expect(result.pass).toBe(true);
    expect(result.sources.map((source) => source.id)).toEqual(["refunds", "shipping"]);
  });

  it("guideline without guidelines is invalid_option", async () => {
    const error = await failure(() => createSelfCorrectingQueryEngine({ engine: fakeEngine([response("x")]), model: fake(), strategy: "guideline" }));
    expect(error.code).toBe("invalid_option");
    const other = await failure(() => createSelfCorrectingQueryEngine({ engine: fakeEngine([response("x")]), model: fake(), strategy: "rewrite", guidelines: "Be brief." }));
    expect(other.code).toBe("invalid_option");
  });
});
