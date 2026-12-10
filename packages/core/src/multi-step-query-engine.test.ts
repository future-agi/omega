import { describe, expect, it as vitestIt } from "vitest";
import type * as Engine from "./multi-step-query-engine.js";
import type { MultiStepQueryEngineOptions } from "./multi-step-query-engine.js";
import { functionModel, type ScriptedTurnFunction } from "./testing/scripted-model.js";
import type { Doc } from "./vector-store.js";

// Loaded before the tests rather than imported statically, so a missing or broken module fails each test by name.
let createMultiStepQueryEngine: typeof Engine.createMultiStepQueryEngine;
let MultiStepQueryEngineError: typeof Engine.MultiStepQueryEngineError;
let MULTI_STEP_QUERY_ENGINE_LIMITS: typeof Engine.MULTI_STEP_QUERY_ENGINE_LIMITS;
let decomposeNextStep: typeof Engine.decomposeNextStep;
async function load(): Promise<void> {
  ({ createMultiStepQueryEngine, MultiStepQueryEngineError, MULTI_STEP_QUERY_ENGINE_LIMITS, decomposeNextStep } = await import("./multi-step-query-engine.js"));
}
/** `it`, after loading the module inside the test itself. */
const it = (name: string, test: () => Promise<void>) => vitestIt(name, async () => { await load(); await test(); });

const QUESTION = "Who leads the team that owns the billing service, and where are they based?";
const STEP_ONE = "Which team owns the billing service?";
const STEP_TWO = "Who leads the payments team and where are they based?";

const TEAM_DOC: Doc = { id: "d-team", pageContent: "The payments team owns the billing service.", metadata: {} };
const LEAD_DOC: Doc = { id: "d-lead", pageContent: "Priya leads the payments team from Lisbon.", metadata: {} };

const kind = (prompt: string) =>
  prompt.startsWith("Answer a complex question one step at a time") ? "step"
    : prompt.startsWith("Answers to the steps") ? "final"
      : prompt.startsWith("Context information") ? "sub" : "other";
const text = (request: Parameters<ScriptedTurnFunction>[0]) => String(request.messages[0]?.content);

interface Retriever {
  readonly queries: string[];
  invoke(query: string): Promise<readonly Doc[]>;
}

/** A retriever that answers each known sub-question with fixed documents and records every query. */
function retriever(byQuery: Record<string, readonly Doc[]> = { [STEP_ONE]: [TEAM_DOC], [STEP_TWO]: [LEAD_DOC], [QUESTION]: [TEAM_DOC] }): Retriever {
  const queries: string[] = [];
  return {
    queries,
    invoke: async (query: string) => {
      queries.push(query);
      return byQuery[query] ?? [];
    }
  };
}

interface Script {
  /** Replies to the step prompts, in order; the last one repeats. */
  readonly steps?: readonly string[];
  readonly final?: string;
  readonly sub?: (prompt: string) => string;
}

const asked = (question: string) => JSON.stringify({ question });
const DONE = JSON.stringify({ done: true });

function model(script: Script = {}) {
  const steps = script.steps ?? [asked(STEP_ONE), asked(STEP_TWO), DONE];
  let step = 0;
  return functionModel({
    respond: (request) => {
      const prompt = text(request);
      const type = kind(prompt);
      if (type === "step") {
        const reply = steps[Math.min(step, steps.length - 1)]!;
        step += 1;
        return { content: reply, usage: { inputTokens: 10, outputTokens: 5 } };
      }
      if (type === "final") return { content: script.final ?? "Priya leads payments, based in Lisbon [1][2].", usage: { inputTokens: 7, outputTokens: 3 } };
      if (script.sub !== undefined) return { content: script.sub(prompt), usage: { inputTokens: 1 } };
      return { content: prompt.includes("Priya") ? "Priya, in Lisbon [1]." : "The payments team [1].", usage: { inputTokens: 1 } };
    }
  });
}

function engine(provider: ReturnType<typeof functionModel>, source: Retriever = retriever(), extra: Partial<MultiStepQueryEngineOptions> = {}) {
  return createMultiStepQueryEngine({ retriever: source, model: provider, ...extra });
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

const kinds = (provider: ReturnType<typeof functionModel>) => provider.requests.map((request) => kind(text(request)));

describe("createMultiStepQueryEngine steps", () => {
  it("asks for the next sub-question with the index summary and every earlier step", async () => {
    const provider = model();
    await (await engine(provider, retriever(), { indexSummary: "Engineering org charts." })).ask(QUESTION);
    const first = text(provider.requests[0]!);
    expect(kind(first)).toBe("step");
    expect(first).toContain("Engineering org charts.");
    expect(first).toContain(`Original question: ${QUESTION}`);
    expect(first).not.toContain("Answer: ");
    const second = text(provider.requests.filter((request) => kind(text(request)) === "step")[1]!);
    expect(second).toContain(`Question: ${STEP_ONE}\nAnswer: The payments team.`);
    const third = text(provider.requests.filter((request) => kind(text(request)) === "step")[2]!);
    expect(third).toContain(`Question: ${STEP_ONE}\nAnswer: The payments team.`);
    expect(third).toContain(`Question: ${STEP_TWO}\nAnswer: Priya, in Lisbon.`);
    const defaults = provider.requests.map((request) => text(request)).find((prompt) => kind(prompt) === "step")!;
    expect(defaults).toContain("{\"done\": true}");
    const plain = model();
    await (await engine(plain)).ask(QUESTION);
    expect(text(plain.requests[0]!)).toContain("Used to answer questions about the documents.");
  });

  it("answers each step from the retriever with citations mapped to document ids", async () => {
    const source = retriever();
    const result = await (await engine(model(), source)).ask(QUESTION);
    expect(source.queries).toEqual([STEP_ONE, STEP_TWO]);
    expect(result.steps).toEqual([
      { question: STEP_ONE, answer: "The payments team [1].", sourceIds: ["d-team"] },
      { question: STEP_TWO, answer: "Priya, in Lisbon [1].", sourceIds: ["d-lead"] }
    ]);
  });

  it("stops with answered when the step model replies done", async () => {
    const provider = model();
    const result = await (await engine(provider)).ask(QUESTION);
    expect(result.stopReason).toBe("answered");
    expect(result.steps).toHaveLength(2);
    expect(kinds(provider)).toEqual(["step", "sub", "step", "sub", "step", "final"]);
    expect(result.calls).toBe(6);
    expect(result.usage).toMatchObject({ inputTokens: 10 * 3 + 1 * 2 + 7, outputTokens: 5 * 3 + 3 });
  });

  it("answers the original question as step one when the first reply is done", async () => {
    const provider = model({ steps: [DONE] });
    const source = retriever();
    const result = await (await engine(provider, source)).ask(QUESTION);
    expect(result.stopReason).toBe("answered");
    expect(source.queries).toEqual([QUESTION]);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0]).toMatchObject({ question: QUESTION, sourceIds: ["d-team"] });
    expect(kinds(provider)).toEqual(["step", "sub", "final"]);
  });

  it("stops with repeated and does not answer a sub-question asked before", async () => {
    const provider = model({ steps: [asked(STEP_ONE), asked(`  ${STEP_ONE}  `)] });
    const source = retriever();
    const result = await (await engine(provider, source)).ask(QUESTION);
    expect(result.stopReason).toBe("repeated");
    expect(result.steps).toHaveLength(1);
    expect(source.queries).toEqual([STEP_ONE]);
    expect(kinds(provider)).toEqual(["step", "sub", "step", "final"]);
  });

  it("stops with max_steps after maxSteps steps", async () => {
    const provider = model({ steps: [asked(STEP_ONE), asked(STEP_TWO), asked("A third question?")] });
    const result = await (await engine(provider, retriever(), { maxSteps: 2 })).ask(QUESTION);
    expect(result.stopReason).toBe("max_steps");
    expect(result.steps).toHaveLength(2);
    expect(kinds(provider)).toEqual(["step", "sub", "step", "sub", "final"]);
    const three = model({ steps: [asked(STEP_ONE), asked(STEP_TWO), asked("A third question?"), asked("A fourth question?")] });
    expect((await (await engine(three)).ask(QUESTION)).steps).toHaveLength(3);
  });

  it("with earlyStopping false the step prompt offers no done reply", async () => {
    const provider = model();
    const result = await (await engine(provider, retriever(), { earlyStopping: false })).ask(QUESTION);
    const prompts = provider.requests.map((request) => text(request)).filter((prompt) => kind(prompt) === "step");
    expect(prompts.length).toBeGreaterThan(0);
    for (const prompt of prompts) expect(prompt).not.toContain("done");
    // A done reply still ends the run, and a repeat still stops it.
    expect(result.stopReason).toBe("answered");
    const repeat = model({ steps: [asked(STEP_ONE), asked(STEP_ONE)] });
    expect((await (await engine(repeat, retriever(), { earlyStopping: false })).ask(QUESTION)).stopReason).toBe("repeated");
  });

  it("combines the step answers in one final call whose citations reach the document ids", async () => {
    const provider = model();
    const result = await (await engine(provider)).ask(QUESTION);
    const finals = provider.requests.map((request) => text(request)).filter((prompt) => kind(prompt) === "final");
    expect(finals).toHaveLength(1);
    expect(finals[0]).toContain(`Question: ${STEP_ONE}\nAnswer: The payments team.`);
    expect(finals[0]).toContain(`Question: ${STEP_TWO}\nAnswer: Priya, in Lisbon.`);
    expect(finals[0]).not.toContain("[1].");
    expect(finals[0]).toContain(`Query: ${QUESTION}`);
    expect(result.answer).toBe("Priya leads payments, based in Lisbon [1][2].");
    expect(result.citedSteps).toEqual([1, 2]);
    expect(result.sourceIds).toEqual(["d-team", "d-lead"]);
    const second = await (await engine(model({ final: "Priya, per the second step [2][9]." }))).ask(QUESTION);
    expect(second.citedSteps).toEqual([2]);
    expect(second.sourceIds).toEqual(["d-lead"]);
    expect(second.answer).toBe("Priya, per the second step [2].");
  });

  it("gives a step with no retrieved documents an empty answer and makes no call for it", async () => {
    const provider = model({ steps: [asked("Is there anything about the moon?"), DONE] });
    const result = await (await engine(provider)).ask(QUESTION);
    expect(result.steps).toEqual([{ question: "Is there anything about the moon?", answer: "", sourceIds: [] }]);
    expect(kinds(provider)).toEqual(["step", "step", "final"]);
    const final = text(provider.requests[2]!);
    expect(final).toContain("No documents were found.");
  });

  it("caps each earlier answer and the earlier steps in the step prompt", async () => {
    const long = model({ steps: [asked(STEP_ONE), DONE], sub: () => "a".repeat(5_000) });
    await (await engine(long)).ask(QUESTION);
    const second = text(long.requests.filter((request) => kind(text(request)) === "step")[1]!);
    expect(second).toContain("a".repeat(MULTI_STEP_QUERY_ENGINE_LIMITS.stepAnswerInPrompt));
    expect(second).not.toContain("a".repeat(MULTI_STEP_QUERY_ENGINE_LIMITS.stepAnswerInPrompt + 1));

    const questions = Array.from({ length: 9 }, (_item, index) => `Question number ${index + 1}?`);
    const many = model({ steps: questions.map(asked), sub: () => "b".repeat(4_500) });
    const source = retriever(Object.fromEntries(questions.map((item) => [item, [TEAM_DOC]])));
    const result = await (await engine(many, source, { maxSteps: 9, maxCalls: 200 })).ask(QUESTION);
    expect(result.steps).toHaveLength(9);
    const prompts = many.requests.map((request) => text(request)).filter((prompt) => kind(prompt) === "step");
    const last = prompts[prompts.length - 1]!;
    expect(last).not.toContain("Question: Question number 1?\n");
    expect(last).toContain("Question: Question number 8?\n");
    expect(last.length).toBeLessThan(MULTI_STEP_QUERY_ENGINE_LIMITS.priorStepsInPrompt + 3_000);
    // The result keeps every step.
    expect(result.steps[0]?.question).toBe("Question number 1?");
  });
});

describe("createMultiStepQueryEngine failures", () => {
  it("refuses an over-long, non-JSON or wrong-shape step reply with invalid_step", async () => {
    const replies = [
      JSON.stringify({ question: "q".repeat(MULTI_STEP_QUERY_ENGINE_LIMITS.stepReply) }),
      "next: who owns billing",
      "[]",
      JSON.stringify({ foo: 1 }),
      JSON.stringify({ question: "" }),
      JSON.stringify({ question: "q".repeat(MULTI_STEP_QUERY_ENGINE_LIMITS.stepQuestion + 1) }),
      JSON.stringify({ question: "fine?", done: true }),
      JSON.stringify({ done: false }),
      JSON.stringify({ question: 7 })
    ];
    for (const reply of replies) {
      const provider = model({ steps: [reply] });
      const error = await rejection((await engine(provider)).ask(QUESTION));
      expect(error).toBeInstanceOf(MultiStepQueryEngineError);
      expect(error).toMatchObject({ code: "invalid_step", step: 1 });
    }
    const late = await rejection((await engine(model({ steps: [asked(STEP_ONE), "nope"] }))).ask(QUESTION));
    expect(late).toMatchObject({ code: "invalid_step", step: 2 });
    const fenced = await (await engine(model({ steps: ["```json\n" + asked(STEP_ONE) + "\n```", DONE] }))).ask(QUESTION);
    expect(fenced.steps).toHaveLength(1);
  });

  it("holds every step and the final answer to one maxCalls budget", async () => {
    const provider = model();
    const error = await rejection((await engine(provider, retriever(), { maxCalls: 3 })).ask(QUESTION));
    expect(error).toMatchObject({ code: "max_calls_exceeded" });
    expect(provider.calls).toBe(3);
    const exact = model();
    expect((await (await engine(exact, retriever(), { maxCalls: 6 })).ask(QUESTION)).calls).toBe(6);
    const short = model();
    expect(await rejection((await engine(short, retriever(), { maxCalls: 5 })).ask(QUESTION))).toMatchObject({ code: "max_calls_exceeded" });
    expect(short.calls).toBe(5);
  });

  it("rejects with the abort reason and starts no call after the signal aborts", async () => {
    const controller = new AbortController();
    const reason = new Error("stop now");
    const provider = functionModel({
      respond: () => {
        controller.abort(reason);
        return { content: asked(STEP_ONE) };
      }
    });
    const source = retriever();
    const run = createMultiStepQueryEngine({ retriever: source, model: provider, signal: controller.signal }).ask(QUESTION);
    expect(await rejection(run)).toBe(reason);
    expect(provider.calls).toBe(1);
    expect(source.queries).toEqual([]);

    const pre = model();
    const aborted = AbortSignal.abort(new Error("early"));
    expect(await rejection((await engine(pre)).ask(QUESTION, { signal: aborted }))).toMatchObject({ message: "early" });
    expect(pre.calls).toBe(0);
  });

  it("names a failed step by number and keeps question and answer text out of every error", async () => {
    const failing: Retriever = {
      queries: [],
      invoke: async (query: string) => {
        if (query === STEP_TWO) throw new Error("backend said SECRET-TEXT");
        return [TEAM_DOC];
      }
    };
    const error = await rejection((await engine(model(), failing)).ask(QUESTION));
    expect(error).toBeInstanceOf(MultiStepQueryEngineError);
    expect(error).toMatchObject({ code: "retrieval_failed", step: 2 });
    expect((error as Error).message).not.toContain("SECRET-TEXT");
    expect((error as Error).message).not.toContain("payments");
    expect(((error as Error).cause as Error).message).toContain("SECRET-TEXT");

    const broken = functionModel({ respond: () => { throw new Error("provider said SECRET-TEXT"); } });
    const modelError = await rejection((await engine(broken)).ask(QUESTION));
    expect(modelError).toMatchObject({ code: "model_failed", step: 1 });
    expect((modelError as Error).message).not.toContain("SECRET-TEXT");
    expect((modelError as Error).message).not.toContain("billing");

    const declined = functionModel({ respond: () => ({ content: "", decline: { reason: "no" } }) });
    expect(await rejection((await engine(declined)).ask(QUESTION))).toMatchObject({ code: "model_declined", step: 1 });

    const syn = functionModel({
      respond: (request) => {
        const type = kind(text(request));
        if (type === "step") return { content: asked(STEP_ONE) };
        throw new Error("synthesis said SECRET-TEXT");
      }
    });
    const synError = await rejection((await engine(syn)).ask(QUESTION));
    expect(synError).toMatchObject({ code: "synthesis_failed", step: 1 });
    expect((synError as Error).message).not.toContain("SECRET-TEXT");
    expect(await rejection((await engine(model())).ask("   "))).toMatchObject({ code: "invalid_question" });
  });
});

describe("createMultiStepQueryEngine options", () => {
  it("refuses a non-boolean earlyStopping, an out-of-range maxSteps or a stepPrompt missing a placeholder with invalid_options", async () => {
    const base = { retriever: retriever(), model: model() };
    const bad: Record<string, unknown>[] = [
      { ...base, earlyStopping: "false" },
      { ...base, earlyStopping: 0 },
      { ...base, maxSteps: 0 },
      { ...base, maxSteps: MULTI_STEP_QUERY_ENGINE_LIMITS.maxSteps + 1 },
      { ...base, maxSteps: 1.5 },
      { ...base, stepPrompt: "Next question for {question} given {steps}" },
      { ...base, stepPrompt: "Next for {summary} {steps}" },
      { ...base, stepPrompt: "Next for {summary} {question}" },
      { ...base, maxCalls: 0 },
      { ...base, indexSummary: "" },
      { ...base, signal: {} },
      { ...base, synthesis: { mode: "nope" } },
      { model: base.model },
      { retriever: {}, model: base.model },
      { retriever: base.retriever }
    ];
    for (const options of bad) {
      let error: unknown;
      try {
        createMultiStepQueryEngine(options as unknown as MultiStepQueryEngineOptions);
      } catch (caught) {
        error = caught;
      }
      expect(error, JSON.stringify(Object.keys(options))).toBeInstanceOf(MultiStepQueryEngineError);
      expect(error).toMatchObject({ code: "invalid_options" });
    }
    const accessor = { ...base };
    Object.defineProperty(accessor, "maxSteps", { get: () => { throw new Error("accessor read"); }, enumerable: true });
    expect(() => createMultiStepQueryEngine(accessor as unknown as MultiStepQueryEngineOptions)).toThrow(/invalid maxSteps/);
    const custom = "Answer a complex question one step at a time. Plan {summary} / {question} / {steps}";
    const provider = model({ steps: [DONE] });
    await (await engine(provider, retriever(), { stepPrompt: custom, earlyStopping: false })).ask(QUESTION);
    expect(text(provider.requests[0]!)).toBe(`Answer a complex question one step at a time. Plan Used to answer questions about the documents. / ${QUESTION} / (none yet)`);
  });

  it("ignores options inherited from an Object.create base", async () => {
    const provider = model();
    const source = retriever();
    const inherited = Object.create({ maxSteps: 1, earlyStopping: "nope", indexSummary: "" }) as Record<string, unknown>;
    inherited["retriever"] = source;
    inherited["model"] = provider;
    const result = await createMultiStepQueryEngine(inherited as unknown as MultiStepQueryEngineOptions).ask(QUESTION);
    expect(result.steps).toHaveLength(2);

    const onlyInherited = Object.create({ retriever: source, model: provider }) as MultiStepQueryEngineOptions;
    expect(() => createMultiStepQueryEngine(onlyInherited)).toThrow(MultiStepQueryEngineError);
  });

  it("decomposeNextStep refuses more than 100 previousSteps with invalid_options and makes no call", async () => {
    expect(MULTI_STEP_QUERY_ENGINE_LIMITS.previousSteps).toBe(100);
    const step = { question: STEP_ONE, answer: "The payments team [1]." };
    const provider = model({ steps: [DONE] });
    const error = await rejection(decomposeNextStep(QUESTION, Array.from({ length: 101 }, () => step), { model: provider }));
    expect(error).toBeInstanceOf(MultiStepQueryEngineError);
    expect(error).toMatchObject({ code: "invalid_options" });
    expect((error as Error).message).not.toContain("payments");
    expect(provider.calls).toBe(0);
    expect(await decomposeNextStep(QUESTION, Array.from({ length: 100 }, () => step), { model: provider })).toEqual({ done: true });
    expect(provider.calls).toBe(1);
  });
});
