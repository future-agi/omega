import { describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Each test loads the module itself, so a missing module fails every test by name.
const load = () => import("./answer-correctness-evaluators.js");

type Reply = string | ModelResponse | Error;

/** A provider that answers from a script, in order, and records each request it was sent. */
function scripted(replies: readonly Reply[]) {
  const requests: ModelRequest[] = [];
  let next = 0;
  const generate = vi.fn(async (request: ModelRequest): Promise<ModelResponse> => {
    requests.push(request);
    const reply = replies[next++];
    if (reply === undefined) throw new Error("script exhausted");
    if (reply instanceof Error) throw reply;
    return typeof reply === "string" ? { content: reply } : reply;
  });
  const provider: ModelProvider = { id: "judge-fixture", supports: ["text"], generate };
  return { provider, requests, generate };
}

const promptOf = (request: ModelRequest | undefined): string => {
  const content = request?.messages[0]?.content;
  return typeof content === "string" ? content : "";
};

const QUERY = "What is the capital of France?";
const RESPONSE = "The capital of France is Paris.";
const REFERENCE = "Paris is the capital of France.";

async function failure(work: Promise<unknown>): Promise<{ code: unknown; message: string; name: string }> {
  const { AnswerEvaluatorError } = await load();
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(AnswerEvaluatorError);
    const typed = error as InstanceType<typeof AnswerEvaluatorError>;
    return { code: typed.code, message: typed.message, name: typed.name };
  }
  throw new Error("expected a rejection");
}

describe("evaluateCorrectness", () => {
  it("returns the judge's 1-5 score, a passing flag against the 4.0 default threshold, the feedback, calls and usage", async () => {
    const { evaluateCorrectness } = await load();
    const { provider, requests } = scripted([{ content: '{"score":4.5,"feedback":"Matches the reference."}', usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 } }]);
    const result = await evaluateCorrectness({ provider, query: QUERY, response: RESPONSE, reference: REFERENCE });
    expect(result).toEqual({ score: 4.5, passing: true, feedback: "Matches the reference.", calls: 1, usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 } });
    expect(requests).toHaveLength(1);
    const prompt = promptOf(requests[0]);
    expect(prompt).toContain(QUERY);
    expect(prompt).toContain(RESPONSE);
    expect(prompt).toContain(REFERENCE);
    expect(requests[0]?.agent.model).toBe("judge-fixture");
  });

  it("passes at exactly the threshold, fails below it, and honours scoreThreshold", async () => {
    const { evaluateCorrectness } = await load();
    const run = async (score: number, scoreThreshold?: number) =>
      (await evaluateCorrectness({ provider: scripted([`{"score":${score},"feedback":"f"}`]).provider, query: QUERY, response: RESPONSE, reference: REFERENCE, ...(scoreThreshold === undefined ? {} : { scoreThreshold }) })).passing;
    expect(await run(4)).toBe(true);
    expect(await run(3.9)).toBe(false);
    expect(await run(3)).toBe(false);
    expect(await run(3, 3)).toBe(true);
    expect(await run(5, 5)).toBe(true);
    expect(await run(4.5, 5)).toBe(false);
  });

  it("accepts a reply wrapped in one code fence and sends the model id given", async () => {
    const { evaluateCorrectness } = await load();
    const { provider, requests } = scripted(['```json\n{"score":2,"feedback":"Wrong city."}\n```']);
    const result = await evaluateCorrectness({ provider, model: "judge-large", query: QUERY, response: "Lyon.", reference: REFERENCE });
    expect(result.score).toBe(2);
    expect(result.passing).toBe(false);
    expect(requests[0]?.agent.model).toBe("judge-large");
  });

  it("rejects a judge reply that is not valid with invalid_judge_reply and no payload text in the message", async () => {
    const { evaluateCorrectness } = await load();
    const SECRET = "planted-answer-text";
    const replies = [
      "not json",
      "[]",
      '{"feedback":"no score"}',
      '{"score":"4","feedback":"string score"}',
      '{"score":0.5,"feedback":"below the scale"}',
      '{"score":5.5,"feedback":"above the scale"}',
      '{"score":null,"feedback":"null"}',
      '{"score":4}',
      '{"score":4,"feedback":7}',
      `{"score":4,"feedback":"${"x".repeat(40000)}"}`
    ];
    for (const reply of replies) {
      const error = await failure(evaluateCorrectness({ provider: scripted([reply]).provider, query: QUERY, response: `${RESPONSE} ${SECRET}`, reference: REFERENCE }));
      expect(error.code).toBe("invalid_judge_reply");
      expect(error.name).toBe("AnswerEvaluatorError");
      expect(error.message).not.toContain(SECRET);
      expect(error.message).not.toContain(QUERY);
    }
  });

  it("refuses bad input before any judge call", async () => {
    const { evaluateCorrectness } = await load();
    const { provider, generate } = scripted([]);
    const base = { provider, query: QUERY, response: RESPONSE, reference: REFERENCE };
    const bad: Record<string, unknown>[] = [
      { query: "  " }, { response: "" }, { reference: "\n" }, { query: 7 },
      { scoreThreshold: 0 }, { scoreThreshold: 5.1 }, { scoreThreshold: Number.NaN }, { scoreThreshold: "4" },
      { model: " " }, { maxReplyChars: 0 }, { signal: {} }
    ];
    for (const patch of bad) {
      const error = await failure(evaluateCorrectness({ ...base, ...patch } as never));
      expect(error.code).toBe("invalid_input");
    }
    expect((await failure(evaluateCorrectness({ ...base, provider: {} as never }))).code).toBe("invalid_input");
    expect((await failure(evaluateCorrectness(null as never))).code).toBe("invalid_input");
    expect(generate).not.toHaveBeenCalled();
  });

  it("reads options only as own data properties: an accessor, an inherited value and a Proxy are refused", async () => {
    const { evaluateCorrectness } = await load();
    const { provider, generate } = scripted([]);
    const accessor = { provider, query: QUERY, reference: REFERENCE, get response() { return RESPONSE; } };
    expect((await failure(evaluateCorrectness(accessor as never))).code).toBe("invalid_input");
    const inherited = Object.create({ response: RESPONSE }) as Record<string, unknown>;
    Object.assign(inherited, { provider, query: QUERY, reference: REFERENCE });
    expect((await failure(evaluateCorrectness(inherited as never))).code).toBe("invalid_input");
    const proxied = new Proxy({ provider, query: QUERY, response: RESPONSE, reference: REFERENCE }, {});
    expect((await failure(evaluateCorrectness(proxied as never))).code).toBe("invalid_input");
    expect(generate).not.toHaveBeenCalled();
  });

  it("fills a custom evalTemplate's placeholders and refuses one that lacks them", async () => {
    const { evaluateCorrectness } = await load();
    const { provider, requests } = scripted(['{"score":5,"feedback":"ok"}']);
    await evaluateCorrectness({ provider, query: QUERY, response: RESPONSE, reference: REFERENCE, evalTemplate: "Q={query}|A={generated_answer}|R={reference_answer}|reply JSON" });
    expect(promptOf(requests[0])).toBe(`Q=${QUERY}|A=${RESPONSE}|R=${REFERENCE}|reply JSON`);
    const { provider: other, generate } = scripted([]);
    const error = await failure(evaluateCorrectness({ provider: other, query: QUERY, response: RESPONSE, reference: REFERENCE, evalTemplate: "grade it" }));
    expect(error.code).toBe("invalid_input");
    expect(generate).not.toHaveBeenCalled();
  });

  it("does not expand placeholders found inside the answer text", async () => {
    const { evaluateCorrectness } = await load();
    const { provider, requests } = scripted(['{"score":5,"feedback":"ok"}']);
    await evaluateCorrectness({ provider, query: "{reference_answer}", response: "{query}", reference: "{generated_answer}", evalTemplate: "Q={query}|A={generated_answer}|R={reference_answer}" });
    expect(promptOf(requests[0])).toBe("Q={reference_answer}|A={query}|R={generated_answer}");
  });

  it("turns a provider failure into model_failed without its message, and a cancelled signal into the signal's reason", async () => {
    const { evaluateCorrectness } = await load();
    const error = await failure(evaluateCorrectness({ provider: scripted([new Error("secret provider detail")]).provider, query: QUERY, response: RESPONSE, reference: REFERENCE }));
    expect(error.code).toBe("model_failed");
    expect(error.message).not.toContain("secret provider detail");
    const controller = new AbortController();
    const reason = new Error("stop now");
    const slow: ModelProvider = { id: "slow", supports: ["text"], generate: () => new Promise<ModelResponse>(() => {}) };
    const pending = evaluateCorrectness({ provider: slow, query: QUERY, response: RESPONSE, reference: REFERENCE, signal: controller.signal });
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  it("maps a provider-thrown AnswerEvaluatorError to model_failed without its code or message", async () => {
    const { evaluateCorrectness, AnswerEvaluatorError } = await load();
    const thrower: ModelProvider = {
      id: "wrapper",
      supports: ["text"],
      generate: () => Promise.reject(new AnswerEvaluatorError("invalid_input", "inner secret text"))
    };
    const error = await failure(evaluateCorrectness({ provider: thrower, query: QUERY, response: RESPONSE, reference: REFERENCE }));
    expect(error.code).toBe("model_failed");
    expect(error.message).not.toContain("inner secret text");
  });

  it("reads text parts of a content array reply", async () => {
    const { evaluateCorrectness } = await load();
    const { provider } = scripted([{ content: [{ type: "text", text: '{"score":4,' }, { type: "text", text: '"feedback":"split"}' }] } as never]);
    const result = await evaluateCorrectness({ provider, query: QUERY, response: RESPONSE, reference: REFERENCE });
    expect(result.feedback).toBe("split");
  });
});

describe("evaluateGuidelines", () => {
  it("scores 1 and passes when the judge says the response follows the guidelines", async () => {
    const { evaluateGuidelines } = await load();
    const { provider, requests } = scripted([{ content: '{"passing":true,"feedback":"Concise and polite."}', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }]);
    const result = await evaluateGuidelines({ provider, query: QUERY, response: RESPONSE, guidelines: "Answer in one sentence." });
    expect(result).toEqual({ score: 1, passing: true, feedback: "Concise and polite.", calls: 1, usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } });
    const prompt = promptOf(requests[0]);
    expect(prompt).toContain("Answer in one sentence.");
    expect(prompt).toContain(QUERY);
    expect(prompt).toContain(RESPONSE);
  });

  it("scores 0 and fails when the judge says it does not", async () => {
    const { evaluateGuidelines } = await load();
    const { provider } = scripted(['{"passing":false,"feedback":"Too long."}']);
    const result = await evaluateGuidelines({ provider, query: QUERY, response: RESPONSE, guidelines: "Answer in one word." });
    expect(result.score).toBe(0);
    expect(result.passing).toBe(false);
    expect(result.feedback).toBe("Too long.");
  });

  it("numbers a list of guidelines in the prompt, in order", async () => {
    const { evaluateGuidelines } = await load();
    const { provider, requests } = scripted(['{"passing":true,"feedback":"ok"}']);
    await evaluateGuidelines({ provider, query: QUERY, response: RESPONSE, guidelines: ["Be brief.", "Name the city."] });
    const prompt = promptOf(requests[0]);
    expect(prompt.indexOf("1. Be brief.")).toBeGreaterThan(-1);
    expect(prompt.indexOf("2. Name the city.")).toBeGreaterThan(prompt.indexOf("1. Be brief."));
  });

  it("refuses blank or empty guidelines and a non-boolean verdict", async () => {
    const { evaluateGuidelines } = await load();
    const { provider, generate } = scripted([]);
    for (const guidelines of ["  ", [], [""], ["ok", 3], 5]) {
      expect((await failure(evaluateGuidelines({ provider, query: QUERY, response: RESPONSE, guidelines } as never))).code).toBe("invalid_input");
    }
    expect(generate).not.toHaveBeenCalled();
    for (const reply of ['{"passing":"yes","feedback":"f"}', '{"passing":1,"feedback":"f"}', '{"feedback":"f"}', '{"passing":true}', "nope"]) {
      const error = await failure(evaluateGuidelines({ provider: scripted([reply]).provider, query: QUERY, response: RESPONSE, guidelines: "Be brief." }));
      expect(error.code).toBe("invalid_judge_reply");
    }
  });
});

describe("scorers and exports", () => {
  it("createCorrectnessScorer does not take scoreThreshold: pass/fail comes from the grader's passThreshold", async () => {
    const { createCorrectnessScorer } = await load();
    const { provider } = scripted(['{"score":4,"feedback":"a"}']);
    // @ts-expect-error scoreThreshold is not an option of the scorer
    const scorer = createCorrectnessScorer({ provider, query: QUERY, scoreThreshold: 9 });
    expect(await scorer(REFERENCE, RESPONSE)).toBe(0.75);
  });

  it("createCorrectnessScorer maps the 1-5 score onto 0-1 and takes the query from a string or a function", async () => {
    const { createCorrectnessScorer } = await load();
    const fixed = scripted(['{"score":5,"feedback":"a"}', '{"score":3,"feedback":"b"}', '{"score":1,"feedback":"c"}']);
    const scorer = createCorrectnessScorer({ provider: fixed.provider, query: QUERY });
    expect(await scorer(REFERENCE, RESPONSE)).toBe(1);
    expect(await scorer(REFERENCE, RESPONSE)).toBe(0.5);
    expect(await scorer(REFERENCE, RESPONSE)).toBe(0);
    expect(promptOf(fixed.requests[0])).toContain(REFERENCE);
    const dynamic = scripted(['{"score":4,"feedback":"d"}']);
    const fromRow = createCorrectnessScorer({ provider: dynamic.provider, query: (expected, actual) => `about ${expected.length}/${actual.length}` });
    expect(await fromRow("ab", "xyz")).toBe(0.75);
    expect(promptOf(dynamic.requests[0])).toContain("about 2/3");
  });

  it("createGuidelineScorer returns 1 or 0", async () => {
    const { createGuidelineScorer } = await load();
    const { provider } = scripted(['{"passing":true,"feedback":"a"}', '{"passing":false,"feedback":"b"}']);
    const scorer = createGuidelineScorer({ provider, query: QUERY, guidelines: "Be brief." });
    expect(await scorer("", RESPONSE)).toBe(1);
    expect(await scorer("", RESPONSE)).toBe(0);
  });

  it("the package barrel exports the evaluators", async () => {
    const barrel = await import("./index.js");
    for (const name of ["evaluateCorrectness", "evaluateGuidelines", "createCorrectnessScorer", "createGuidelineScorer", "AnswerEvaluatorError"]) {
      expect(typeof (barrel as Record<string, unknown>)[name], name).toBe("function");
    }
  }, 60_000);
});

describe("how-to examples", () => {
  it("the correctness and guideline example runs as written", async () => {
    const { evaluateCorrectness, evaluateGuidelines } = await load();
    const scriptedJudge = (reply: string): ModelProvider => scripted([reply]).provider;
    const correctness = await evaluateCorrectness({
      provider: scriptedJudge('{"score":4.5,"feedback":"Names Paris, as the reference does."}'),
      query: "What is the capital of France?",
      response: "The capital of France is Paris.",
      reference: "Paris is the capital of France.",
      scoreThreshold: 4
    });
    // correctness.score is 4.5 and correctness.passing is true.

    const guidelines = await evaluateGuidelines({
      provider: scriptedJudge('{"passing":false,"feedback":"The answer has two sentences."}'),
      query: "What is the capital of France?",
      response: "Paris. It is also the largest city.",
      guidelines: ["Answer in one sentence.", "Do not add facts that were not asked for."]
    });
    // guidelines.score is 0 and guidelines.passing is false.
    expect(correctness).toMatchObject({ score: 4.5, passing: true });
    expect(guidelines).toMatchObject({ score: 0, passing: false });
  });

  it("the scorer example runs as written", async () => {
    const { createCorrectnessScorer } = await load();
    const scriptedJudge = (reply: string): ModelProvider => scripted([reply]).provider;
    const scorer = createCorrectnessScorer({
      provider: scriptedJudge('{"score":3,"feedback":"Partly correct."}'),
      query: (expected) => `Question for the reference: ${expected}`
    });
    const normalized = await scorer("Paris is the capital of France.", "France has a capital."); // 0.5
    expect(normalized).toBe(0.5);
  });
});

describe("review hardening", () => {
  it("errors for every evaluator carry no payload text: not the reply, the guidelines or the invalid input", async () => {
    const { evaluateCorrectness, evaluateGuidelines } = await load();
    const planted = "planted-payload-marker";
    const errors = [
      await failure(evaluateCorrectness({ provider: scripted([`{"score":9,"feedback":"${planted}"}`]).provider, query: planted, response: planted, reference: planted })),
      await failure(evaluateGuidelines({ provider: scripted([`{"passing":"${planted}","feedback":"f"}`]).provider, query: planted, response: planted, guidelines: planted })),
      await failure(evaluateGuidelines({ provider: scripted([]).provider, query: planted, response: planted, guidelines: [planted, 3 as never] })),
      await failure(evaluateCorrectness({ provider: scripted([]).provider, query: planted, response: planted, reference: planted, scoreThreshold: planted as never }))
    ];
    for (const error of errors) expect(error.message).not.toContain(planted);
  });

  it("an accessor on an optional field is refused, and the getter is not run", async () => {
    const { evaluateCorrectness } = await load();
    const { provider, generate } = scripted([]);
    let ran = false;
    const options = { provider, query: QUERY, response: RESPONSE, reference: REFERENCE, get scoreThreshold() { ran = true; return 3; } };
    expect((await failure(evaluateCorrectness(options as never))).code).toBe("invalid_input");
    expect(ran).toBe(false);
    expect(generate).not.toHaveBeenCalled();
  });

  it("the correctness scorer sends the row's expected as the reference and actual as the response", async () => {
    const { createCorrectnessScorer } = await load();
    const { provider, requests } = scripted(['{"score":5,"feedback":"a"}']);
    await createCorrectnessScorer({ provider, query: QUERY })("EXPECTED-TEXT", "ACTUAL-TEXT");
    const prompt = promptOf(requests[0]);
    expect(prompt.indexOf("EXPECTED-TEXT")).toBeGreaterThan(prompt.indexOf("Reference answer:"));
    expect(prompt.indexOf("EXPECTED-TEXT")).toBeLessThan(prompt.indexOf("Generated answer:"));
    expect(prompt.indexOf("ACTUAL-TEXT")).toBeGreaterThan(prompt.indexOf("Generated answer:"));
  });

  it("usage holds only the fields the provider reported, and drops negative or non-finite values", async () => {
    const { evaluateCorrectness } = await load();
    const run = async (usage: unknown) => (await evaluateCorrectness({ provider: scripted([{ content: '{"score":4,"feedback":"f"}', ...(usage === undefined ? {} : { usage }) } as never]).provider, query: QUERY, response: RESPONSE, reference: REFERENCE })).usage;
    expect(await run(undefined)).toEqual({});
    expect(await run({ inputTokens: 7 })).toEqual({ inputTokens: 7 });
    expect(await run({ inputTokens: -1, outputTokens: Number.NaN, totalTokens: 9 })).toEqual({ totalTokens: 9 });
  });

  it("maxReplyChars bounds the parsed reply at its exact length", async () => {
    const { evaluateCorrectness } = await load();
    const reply = '{"score":4,"feedback":"f"}';
    const run = (maxReplyChars: number) => evaluateCorrectness({ provider: scripted([reply]).provider, query: QUERY, response: RESPONSE, reference: REFERENCE, maxReplyChars });
    await expect(run(reply.length)).resolves.toMatchObject({ score: 4 });
    expect((await failure(run(reply.length - 1))).code).toBe("invalid_judge_reply");
  });

  it("scoreThreshold accepts 1 and 5 and refuses values outside them", async () => {
    const { evaluateCorrectness } = await load();
    const run = (scoreThreshold: number) => evaluateCorrectness({ provider: scripted(['{"score":1,"feedback":"f"}']).provider, query: QUERY, response: RESPONSE, reference: REFERENCE, scoreThreshold });
    expect((await run(1)).passing).toBe(true);
    expect((await failure(run(0.99))).code).toBe("invalid_input");
  });

  it("guidelines over 50 items and sparse lists are refused", async () => {
    const { evaluateGuidelines } = await load();
    const { provider, generate } = scripted([]);
    const many = Array.from({ length: 51 }, () => "rule");
    expect((await failure(evaluateGuidelines({ provider, query: QUERY, response: RESPONSE, guidelines: many }))).code).toBe("invalid_input");
    // eslint-disable-next-line no-sparse-arrays
    expect((await failure(evaluateGuidelines({ provider, query: QUERY, response: RESPONSE, guidelines: ["a", , "c"] as never }))).code).toBe("invalid_input");
    expect(generate).not.toHaveBeenCalled();
  });

  it("a custom evalTemplate needs all three placeholders and replaces every occurrence of each", async () => {
    const { evaluateCorrectness } = await load();
    const { provider, requests, generate } = scripted(['{"score":5,"feedback":"f"}']);
    const partial = await failure(evaluateCorrectness({ provider, query: QUERY, response: RESPONSE, reference: REFERENCE, evalTemplate: "{query} {generated_answer}" }));
    expect(partial.code).toBe("invalid_input");
    expect(generate).not.toHaveBeenCalled();
    await evaluateCorrectness({ provider, query: "Q", response: "A", reference: "R", evalTemplate: "{query}/{query}/{generated_answer}/{reference_answer}" });
    expect(promptOf(requests[0])).toBe("Q/Q/A/R");
  });

  it("a fenced reply works with the language tag on the same line as the JSON, and a plain fence", async () => {
    const { evaluateCorrectness } = await load();
    for (const reply of ['```json{"score":4,"feedback":"f"}```', '```JSON {"score":4,"feedback":"f"}```', '```\n{"score":4,"feedback":"f"}\n```']) {
      const result = await evaluateCorrectness({ provider: scripted([reply]).provider, query: QUERY, response: RESPONSE, reference: REFERENCE });
      expect(result.score).toBe(4);
    }
  });

  it("a provider response that is not an object is an invalid judge reply", async () => {
    const { evaluateCorrectness } = await load();
    for (const response of [null, "text", 7]) {
      const error = await failure(evaluateCorrectness({ provider: { id: "bad", supports: ["text"], generate: async () => response as never }, query: QUERY, response: RESPONSE, reference: REFERENCE }));
      expect(error.code).toBe("invalid_judge_reply");
    }
  });

  it("an already aborted signal rejects with its reason before any call", async () => {
    const { evaluateGuidelines } = await load();
    const { provider, generate } = scripted([]);
    const reason = new Error("early");
    const controller = new AbortController();
    controller.abort(reason);
    await expect(evaluateGuidelines({ provider, query: QUERY, response: RESPONSE, guidelines: "g", signal: controller.signal })).rejects.toBe(reason);
    expect(generate).not.toHaveBeenCalled();
  });
});
