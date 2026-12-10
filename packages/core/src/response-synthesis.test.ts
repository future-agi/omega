import { describe, expect, it as vitestIt } from "vitest";
import { longContextReorder } from "./retriever-transforms.js";
import type * as Synthesis from "./response-synthesis.js";
import type { SynthesizeResponseOptions } from "./response-synthesis.js";
import { functionModel } from "./testing/scripted-model.js";
import type { TokenTokenizer } from "./token-splitter.js";
import type { Doc } from "./vector-store.js";

// Loaded before the tests rather than imported statically, so a missing or broken module fails each test by name.
let RESPONSE_SYNTHESIS_PROMPTS: typeof Synthesis.RESPONSE_SYNTHESIS_PROMPTS;
let ResponseSynthesisError: typeof Synthesis.ResponseSynthesisError;
let summarizeDocuments: typeof Synthesis.summarizeDocuments;
let synthesizeResponse: typeof Synthesis.synthesizeResponse;
async function load(): Promise<void> {
  ({ RESPONSE_SYNTHESIS_PROMPTS, ResponseSynthesisError, summarizeDocuments, synthesizeResponse } = await import("./response-synthesis.js"));
}
/** `it`, after loading the module inside the test itself. */
const it = (name: string, test: () => Promise<void>) => vitestIt(name, async () => { await load(); await test(); });

// One token per code point, so every budget below is exact arithmetic on the prompt's length.
const chars: TokenTokenizer<string> = { encode: (text) => Array.from(text), decode: (tokens) => tokens.join("") };
const template = "Q:{query}|C:{context}"; // "Q:q|C:" is 6 tokens
const refineTemplate = "Q:{query}|A:{answer}|C:{context}"; // "Q:q|A:ans1|C:" is 13 tokens

const doc = (pageContent: string, id?: string): Doc => ({ ...(id === undefined ? {} : { id }), pageContent, metadata: {} });
const abc = [doc("aaaa", "a"), doc("bbbb", "b"), doc("cccc", "c")];

function answering(prefix = "ans") {
  return functionModel({ respond: (_request, { call }) => `${prefix}${call}` });
}
const prompts = (model: ReturnType<typeof functionModel>) => model.requests.map((request) => request.messages[0]?.content);
const base = (model: ReturnType<typeof functionModel>, extra: Partial<SynthesizeResponseOptions> = {}): SynthesizeResponseOptions =>
  ({ model, maxInputTokens: 20, tokenizer: chars, template, refineTemplate, citations: false, ...extra });

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("synthesizeResponse modes", () => {
  it("compact packs as many documents as fit per call, then refines across packs", async () => {
    const model = answering();
    const result = await synthesizeResponse("q", abc, base(model));
    expect(prompts(model)).toEqual(["Q:q|C:aaaa\n\nbbbb", "Q:q|A:ans1|C:cccc"]);
    expect(result).toMatchObject({ answer: "ans2", calls: 2 });
  });

  it("compact is the default mode", async () => {
    const model = answering();
    await synthesizeResponse("q", abc, base(model, { mode: "compact" }));
    const implicit = answering();
    await synthesizeResponse("q", abc, base(implicit));
    expect(prompts(implicit)).toEqual(prompts(model));
  });

  it("refine makes one call per document and carries the running answer forward", async () => {
    const model = answering();
    const result = await synthesizeResponse("q", abc, base(model, { mode: "refine" }));
    expect(prompts(model)).toEqual(["Q:q|C:aaaa", "Q:q|A:ans1|C:bbbb", "Q:q|A:ans2|C:cccc"]);
    expect(result).toMatchObject({ answer: "ans3", calls: 3 });
  });

  it("refine splits a document larger than the budget into pieces, one call each, losing nothing", async () => {
    const model = answering();
    const text = "0123456789abcdefghijklmnopqrst";
    await synthesizeResponse("q", [doc(text)], base(model, { mode: "refine" }));
    expect(prompts(model)).toEqual(["Q:q|C:0123456789abcd", "Q:q|A:ans1|C:efghijk", "Q:q|A:ans2|C:lmnopqr", "Q:q|A:ans3|C:st"]);
    for (const prompt of prompts(model)) expect((prompt as string).length).toBeLessThanOrEqual(20);
  });

  it("tree_summarize summarizes packs, then the summaries, and stops at one node", async () => {
    const model = answering("s");
    const docs = [doc("aaaa"), doc("bbbb"), doc("cccc"), doc("dddd")];
    const result = await synthesizeResponse("q", docs, base(model, { mode: "tree_summarize", maxInputTokens: 16 }));
    expect(prompts(model)).toEqual(["Q:q|C:aaaa\n\nbbbb", "Q:q|C:cccc\n\ndddd", "Q:q|C:s1\n\ns2"]);
    expect(result).toMatchObject({ answer: "s3", calls: 3 });
  });

  it("tree_summarize fails with no_progress when the summaries do not shrink", async () => {
    const model = functionModel({ respond: () => "0123456789" });
    const docs = [doc("aaaa"), doc("bbbb"), doc("cccc"), doc("dddd")];
    const error = await rejection(synthesizeResponse("q", docs, base(model, { mode: "tree_summarize", maxInputTokens: 16 })));
    expect(error).toBeInstanceOf(ResponseSynthesisError);
    expect(error).toMatchObject({ code: "no_progress" });
    expect(model.calls).toBe(2);
  });

  it("simple truncates the context to the budget and makes one call", async () => {
    const model = answering();
    const result = await synthesizeResponse("q", abc, base(model, { mode: "simple", maxInputTokens: 16 }));
    expect(prompts(model)).toEqual(["Q:q|C:aaaa\n\nbbbb"]);
    expect(result).toMatchObject({ answer: "ans1", calls: 1 });
  });

  it("accumulate answers each pack on its own and concatenates the answers in input order", async () => {
    const model = answering();
    const result = await synthesizeResponse("q", abc, base(model, { mode: "accumulate", maxInputTokens: 16 }));
    expect(prompts(model)).toEqual(["Q:q|C:aaaa\n\nbbbb", "Q:q|C:cccc"]);
    expect(result).toMatchObject({ answer: "ans1\n\nans2", calls: 2 });
  });

  it("packs in input order, so a caller can apply longContextReorder first", async () => {
    const model = answering();
    const docs = [doc("1111"), doc("2222"), doc("3333"), doc("4444")];
    await synthesizeResponse("q", longContextReorder(docs), base(model, { mode: "simple", maxInputTokens: 1000 }));
    expect(prompts(model)).toEqual(["Q:q|C:2222\n\n4444\n\n3333\n\n1111"]);
  });

  it("returns an empty answer with no model call for no documents", async () => {
    const model = answering();
    for (const mode of ["compact", "refine", "tree_summarize", "simple", "accumulate"] as const) {
      expect(await synthesizeResponse("q", [], base(model, { mode }))).toEqual({
        answer: "", sourceIds: [], citedDocuments: [], unknownCitations: 0, calls: 0, usage: {}
      });
    }
    expect(model.calls).toBe(0);
  });
});

describe("synthesizeResponse citations", () => {
  it("numbers the documents, maps [n] back to ids in first-citation order, and drops and counts unknown numbers", async () => {
    const model = functionModel({ respond: () => "Foo [2] bar [1][2] baz [7] qux [3, 9]." });
    const docs = [doc("alpha", "d1"), doc("beta", "d2"), doc("gamma")];
    const result = await synthesizeResponse("q", docs, base(model, { mode: "simple", maxInputTokens: 1000, citations: true }));
    expect(prompts(model)).toEqual(["Q:q|C:[1] alpha\n\n[2] beta\n\n[3] gamma"]);
    expect(result.answer).toBe("Foo [2] bar [1][2] baz qux [3].");
    expect(result.sourceIds).toEqual(["d2", "d1"]);
    expect(result.citedDocuments).toEqual([2, 1, 3]);
    expect(result.unknownCitations).toBe(2);
  });

  it("keeps the global numbers across packs and refine steps", async () => {
    const model = functionModel({ respond: (_request, { call }) => (call === 1 ? "x [1]" : "y [3] [2]") });
    const result = await synthesizeResponse("q", abc, base(model, { citations: true, maxInputTokens: 26 }));
    expect(prompts(model)).toEqual(["Q:q|C:[1] aaaa\n\n[2] bbbb", "Q:q|A:x [1]|C:[3] cccc"]);
    expect(result).toMatchObject({ answer: "y [3] [2]", sourceIds: ["c", "b"], unknownCitations: 0 });
  });

  it("numbers documents and maps citations by default", async () => {
    const model = functionModel({ respond: () => "see [2]" });
    const result = await synthesizeResponse("q", abc, { model, maxInputTokens: 1000, tokenizer: chars, template, refineTemplate, mode: "simple" });
    expect(prompts(model)).toEqual(["Q:q|C:[1] aaaa\n\n[2] bbbb\n\n[3] cccc"]);
    expect(result).toMatchObject({ answer: "see [2]", sourceIds: ["b"], citedDocuments: [2] });
  });

  it("leaves the answer and documents unnumbered with citations false", async () => {
    const model = functionModel({ respond: () => "see [1]" });
    const result = await synthesizeResponse("q", abc, base(model, { mode: "simple", maxInputTokens: 1000, citations: false }));
    expect(prompts(model)).toEqual(["Q:q|C:aaaa\n\nbbbb\n\ncccc"]);
    expect(result).toMatchObject({ answer: "see [1]", sourceIds: [], citedDocuments: [], unknownCitations: 0 });
  });

  it("the default templates ask for citations unless citations is false", async () => {
    const model = answering();
    await synthesizeResponse("q", abc, { model, maxInputTokens: 10_000, mode: "simple", citations: true });
    await synthesizeResponse("q", abc, { model, maxInputTokens: 10_000, mode: "simple", citations: false });
    const [cited, plain] = prompts(model) as string[];
    expect(cited).toContain("[1] aaaa");
    expect(cited).toMatch(/cite/i);
    expect(plain).not.toMatch(/cite/i);
    expect(RESPONSE_SYNTHESIS_PROMPTS.answer).toContain("{query}");
    expect(RESPONSE_SYNTHESIS_PROMPTS.answer).toContain("{context}");
    expect(Object.isFrozen(RESPONSE_SYNTHESIS_PROMPTS)).toBe(true);
  });
});

describe("synthesizeResponse limits, cancellation and accounting", () => {
  it("enforces maxCalls as a hard cap with a typed error, before the extra call", async () => {
    const model = answering();
    const error = await rejection(synthesizeResponse("q", abc, base(model, { mode: "refine", maxCalls: 2 })));
    expect(error).toBeInstanceOf(ResponseSynthesisError);
    expect(error).toMatchObject({ code: "max_calls_exceeded" });
    expect(model.calls).toBe(2);
  });

  it("stops before the next call when the signal aborts mid-run", async () => {
    const controller = new AbortController();
    const reason = new Error("stop now");
    const model = functionModel({ respond: (_request, { call }) => { controller.abort(reason); return `ans${call}`; } });
    const error = await rejection(synthesizeResponse("q", abc, base(model, { mode: "refine", signal: controller.signal })));
    expect(error).toBe(reason);
    expect(model.calls).toBe(1);
  });

  it("passes the signal to the model and rejects at once on an already aborted signal", async () => {
    const controller = new AbortController();
    const model = answering();
    await synthesizeResponse("q", abc, base(model, { mode: "simple", maxInputTokens: 1000, signal: controller.signal, modelName: "chosen" }));
    expect(model.requests[0]?.signal).toBe(controller.signal);
    expect(model.requests[0]?.agent.model).toBe("chosen");
    controller.abort();
    await expect(synthesizeResponse("q", abc, base(model, { signal: controller.signal }))).rejects.toBeDefined();
    expect(model.calls).toBe(1);
  });

  it("sums usage over every call", async () => {
    const model = functionModel({
      respond: (_request, { call }) => ({
        content: `ans${call}`,
        usage: call === 1 ? { inputTokens: 10, outputTokens: 2, totalTokens: 12 } : { inputTokens: 5, outputTokens: 1, totalTokens: 6, costUsd: 0.5 }
      })
    });
    const result = await synthesizeResponse("q", abc, base(model));
    expect(result.usage).toEqual({ inputTokens: 15, outputTokens: 3, totalTokens: 18, costUsd: 0.5 });
  });

  it("wraps a model failure in a typed error that carries no prompt text", async () => {
    const failure = new Error("upstream echoed aaaa");
    const model = functionModel({ respond: () => failure });
    const error = await rejection(synthesizeResponse("q", abc, base(model)));
    expect(error).toBeInstanceOf(ResponseSynthesisError);
    expect(error).toMatchObject({ code: "model_failed", cause: failure });
    expect((error as Error).message).not.toContain("aaaa");
  });
});

describe("synthesizeResponse options", () => {
  it("requires a bounded maxInputTokens", async () => {
    const model = answering();
    for (const maxInputTokens of [undefined, 0, -1, 1.5, Number.NaN, 1e12]) {
      const error = await rejection(synthesizeResponse("q", abc, { model, maxInputTokens } as unknown as SynthesizeResponseOptions));
      expect(error).toMatchObject({ code: "invalid_options" });
    }
    expect(model.calls).toBe(0);
  });

  it("refuses a custom template without {query} or {context}", async () => {
    const model = answering();
    for (const bad of ["C:{context}", "Q:{query}"]) {
      expect(await rejection(synthesizeResponse("q", abc, base(model, { template: bad })))).toMatchObject({ code: "invalid_options" });
    }
    expect(await rejection(synthesizeResponse("q", abc, base(model, { refineTemplate: "Q:{query}|C:{context}" })))).toMatchObject({ code: "invalid_options" });
    expect(model.calls).toBe(0);
  });

  it("fills placeholders in one pass, so text inside a document or the query is never expanded", async () => {
    const model = answering();
    await synthesizeResponse("{context}", [doc("{query} and {answer}")], base(model, { mode: "simple", maxInputTokens: 1000 }));
    expect(prompts(model)).toEqual(["Q:{context}|C:{query} and {answer}"]);
  });

  it("fails with budget_too_small when even one token of context cannot fit", async () => {
    const model = answering();
    const error = await rejection(synthesizeResponse("q", abc, base(model, { maxInputTokens: 6 })));
    expect(error).toMatchObject({ code: "budget_too_small" });
    expect(model.calls).toBe(0);
  });

  it("reads only own option fields", async () => {
    const model = answering();
    const options = Object.assign(Object.create({ mode: "refine", maxCalls: 1 }) as object, base(model)) as SynthesizeResponseOptions;
    const result = await synthesizeResponse("q", abc, options);
    expect(result.calls).toBe(2); // compact, with the default maxCalls
  });

  it("refuses a citations value that is not true or false", async () => {
    const model = answering();
    for (const citations of ["false", 0, null]) {
      const error = await rejection(synthesizeResponse("q", abc, base(model, { citations } as unknown as Partial<SynthesizeResponseOptions>)));
      expect(error).toMatchObject({ code: "invalid_options" });
    }
    expect(model.calls).toBe(0);
  });

  it("refuses documents without string pageContent", async () => {
    const model = answering();
    const error = await rejection(synthesizeResponse("q", [{ metadata: {} } as unknown as Doc], base(model)));
    expect(error).toMatchObject({ code: "invalid_documents" });
  });
});

describe("summarizeDocuments", () => {
  const overhead = (name: "summarize" | "combine") => RESPONSE_SYNTHESIS_PROMPTS[name].replace("{context}", "").length;
  const hundred = (c: string) => c.repeat(100);

  it("stuff summarizes every document in one call", async () => {
    const model = answering("m");
    const result = await summarizeDocuments(abc, { model, strategy: "stuff", maxInputTokens: 10_000, tokenizer: chars });
    expect(model.calls).toBe(1);
    expect(prompts(model)[0]).toBe(RESPONSE_SYNTHESIS_PROMPTS.summarize.replace("{context}", "aaaa\n\nbbbb\n\ncccc"));
    expect(result).toEqual({ summary: "m1", calls: 1, usage: {} });
  });

  it("stuff refuses, with a typed error and no call, when the documents do not fit", async () => {
    const model = answering("m");
    const error = await rejection(summarizeDocuments([doc(hundred("x"))], { model, strategy: "stuff", maxInputTokens: overhead("summarize") + 50, tokenizer: chars }));
    expect(error).toBeInstanceOf(ResponseSynthesisError);
    expect(error).toMatchObject({ code: "does_not_fit" });
    expect(model.calls).toBe(0);
  });

  it("map_reduce summarizes each pack, then combines the summaries", async () => {
    const model = answering("m");
    const docs = [doc(hundred("a")), doc(hundred("b")), doc(hundred("c"))];
    const maxInputTokens = Math.max(overhead("summarize") + 202, overhead("combine") + 6);
    const result = await summarizeDocuments(docs, { model, strategy: "map_reduce", maxInputTokens, tokenizer: chars });
    expect(prompts(model)).toEqual([
      RESPONSE_SYNTHESIS_PROMPTS.summarize.replace("{context}", `${hundred("a")}\n\n${hundred("b")}`),
      RESPONSE_SYNTHESIS_PROMPTS.summarize.replace("{context}", hundred("c")),
      RESPONSE_SYNTHESIS_PROMPTS.combine.replace("{context}", "m1\n\nm2")
    ]);
    expect(result).toMatchObject({ summary: "m3", calls: 3 });
  });

  it("map_reduce is the default strategy, and one pack needs one call", async () => {
    const model = answering("m");
    const result = await summarizeDocuments(abc, { model, maxInputTokens: 10_000, tokenizer: chars });
    expect(result).toMatchObject({ summary: "m1", calls: 1 });
  });

  it("refine summarizes the first document, then refines the summary with each next one", async () => {
    const model = answering("m");
    const result = await summarizeDocuments(abc.slice(0, 2), { model, strategy: "refine", maxInputTokens: 10_000, tokenizer: chars });
    expect(prompts(model)).toEqual([
      RESPONSE_SYNTHESIS_PROMPTS.summarize.replace("{context}", "aaaa"),
      RESPONSE_SYNTHESIS_PROMPTS.refineSummary.replace("{answer}", "m1").replace("{context}", "bbbb")
    ]);
    expect(result).toMatchObject({ summary: "m2", calls: 2 });
  });

  it("returns an empty summary with no call for no documents, and enforces maxCalls", async () => {
    const model = answering("m");
    expect(await summarizeDocuments([], { model, maxInputTokens: 100, tokenizer: chars })).toEqual({ summary: "", calls: 0, usage: {} });
    const error = await rejection(summarizeDocuments(abc, { model, strategy: "refine", maxInputTokens: 10_000, maxCalls: 1, tokenizer: chars }));
    expect(error).toMatchObject({ code: "max_calls_exceeded" });
    expect(model.calls).toBe(1);
  });
});

describe("error messages carry no document, query or answer text", () => {
  it("for every typed error", async () => {
    const secret = "SECRETDOC";
    const docs = [doc(`${secret}${"z".repeat(40)}`), doc(`${secret}${"y".repeat(40)}`)];
    const errors = [
      await rejection(synthesizeResponse("SECRETQUERY", docs, base(answering(), { maxInputTokens: 5 }))),
      await rejection(synthesizeResponse("SECRETQUERY", docs, base(answering(), { mode: "refine", maxCalls: 1, maxInputTokens: 200 }))),
      await rejection(synthesizeResponse("SECRETQUERY", docs, base(functionModel({ respond: () => `${secret}${"w".repeat(30)}` }), { mode: "tree_summarize", maxInputTokens: 60 }))),
      await rejection(synthesizeResponse("SECRETQUERY", docs, base(functionModel({ respond: () => new Error(secret) })))),
      await rejection(summarizeDocuments(docs, { model: answering(), strategy: "stuff", maxInputTokens: 100, tokenizer: chars })),
      await rejection(synthesizeResponse("SECRETQUERY", docs, base(answering(), { template: `${secret} {query}` })))
    ];
    expect(errors.map((error) => (error as ResponseSynthesisError).code)).toEqual([
      "budget_too_small", "max_calls_exceeded", "no_progress", "model_failed", "does_not_fit", "invalid_options"
    ]);
    for (const error of errors) {
      expect(error).toBeInstanceOf(ResponseSynthesisError);
      expect((error as Error).message).not.toMatch(/SECRET/);
    }
  });
});

describe("self-review repairs", () => {
  it("removing an unknown citation keeps the line and paragraph breaks around it", async () => {
    const model = functionModel({ respond: (_request, { call }) => (call === 1 ? "One [1]." : "[7] Two [2].") });
    const result = await synthesizeResponse("q", abc, base(model, { mode: "accumulate", citations: true, maxInputTokens: 24 }));
    expect(result.answer).toBe("One [1].\n\n Two [2].");
    expect(result.unknownCitations).toBe(1);
  });

  it("simple mode counts a citation of a document truncated away as unknown", async () => {
    const model = functionModel({ respond: () => "See [1] and [3]." });
    const result = await synthesizeResponse("q", abc, base(model, { mode: "simple", citations: true, maxInputTokens: 24 }));
    expect(prompts(model)).toEqual(["Q:q|C:[1] aaaa\n\n[2] bbbb"]);
    expect(result).toMatchObject({ answer: "See [1] and.", sourceIds: ["a"], citedDocuments: [1], unknownCitations: 1 });
  });

  it("maps citations to the ids read before the calls, even if the caller's array changes during the run", async () => {
    const docs = [doc("aaaa", "a"), doc("bbbb", "b")];
    const model = functionModel({ respond: () => { docs[0] = doc("zzzz", "changed"); return "x [1]"; } });
    const result = await synthesizeResponse("q", docs, base(model, { mode: "simple", citations: true, maxInputTokens: 1000 }));
    expect(result.sourceIds).toEqual(["a"]);
  });

  it("never calls an accessor element of the documents array", async () => {
    const model = answering();
    let reads = 0;
    const docs: Doc[] = [];
    Object.defineProperty(docs, 0, { get: () => { reads += 1; return doc("aaaa"); }, enumerable: true });
    expect(await rejection(synthesizeResponse("q", docs, base(model)))).toMatchObject({ code: "invalid_documents" });
    expect(reads).toBe(0);
  });

  it("rejects with an already aborted signal's reason even with no documents", async () => {
    const controller = new AbortController();
    const reason = new Error("aborted early");
    controller.abort(reason);
    const model = answering();
    expect(await rejection(synthesizeResponse("q", [], base(model, { signal: controller.signal })))).toBe(reason);
    expect(await rejection(summarizeDocuments([], { model, maxInputTokens: 100, signal: controller.signal }))).toBe(reason);
  });

  it("a provider decline is a typed error, not an answer", async () => {
    const model = functionModel({ respond: () => ({ content: "", decline: { kind: "content_blocked" } } as never) });
    const error = await rejection(synthesizeResponse("q", abc, base(model)));
    expect(error).toBeInstanceOf(ResponseSynthesisError);
    expect(error).toMatchObject({ code: "model_declined" });
  });

  it("non-text content is an invalid_response error", async () => {
    for (const content of [42, [{ type: "tool_call", id: "x" }]]) {
      const model = functionModel({ respond: () => ({ content } as never) });
      expect(await rejection(synthesizeResponse("q", abc, base(model)))).toMatchObject({ code: "invalid_response" });
    }
  });
});

describe("synthesizeResponse citation parsing", () => {
  const cite = (reply: string) => {
    const model = functionModel({ respond: () => reply });
    return synthesizeResponse("q", abc, base(model, { mode: "simple", maxInputTokens: 1000, citations: true }));
  };

  it("reads an answer with a long run of spaces or tabs in linear time", async () => {
    const spaces = " ".repeat(200_000);
    const tabs = "\t".repeat(200_000);
    const started = performance.now();
    const kept = await cite(`a${spaces}b [1]`);
    const dropped = await cite(`a${tabs}[9]`);
    const unmatched = await cite(`${spaces}x`);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(kept).toMatchObject({ answer: `a${spaces}b [1]`, citedDocuments: [1], unknownCitations: 0 });
    expect(dropped).toMatchObject({ answer: "a", citedDocuments: [], unknownCitations: 1 });
    expect(unmatched).toMatchObject({ answer: `${spaces}x`, citedDocuments: [], unknownCitations: 0 });
  });

  it("does not read a bracketed number right after a word as a citation", async () => {
    expect(await cite("Use arr[0] to get it [1].")).toMatchObject({
      answer: "Use arr[0] to get it [1].", sourceIds: ["a"], citedDocuments: [1], unknownCitations: 0
    });
    expect(await cite("See RFC[2119] [1].")).toMatchObject({ answer: "See RFC[2119] [1].", citedDocuments: [1], unknownCitations: 0 });
    expect(await cite("Use arr[1] for the second [2].")).toMatchObject({ sourceIds: ["b"], citedDocuments: [2], unknownCitations: 0 });
    expect(await cite("x[1] and m[0][2]")).toMatchObject({ answer: "x[1] and m[0][2]", citedDocuments: [], unknownCitations: 0 });
  });

  it("reads a citation right after a letter of a script without word spaces, or any non-ASCII letter", async () => {
    expect(await cite("\u6771\u4eac\u306f\u9996\u90fd\u3067\u3059[1]\u3002")).toMatchObject({ citedDocuments: [1], unknownCitations: 0 });
    expect(await cite("\u0e1b\u0e23\u0e30\u0e40\u0e17\u0e28[2] \u9996\u90fd[9]")).toMatchObject({
      answer: "\u0e1b\u0e23\u0e30\u0e40\u0e17\u0e28[2] \u9996\u90fd", citedDocuments: [2], unknownCitations: 1
    });
    expect(await cite("caf\u00e9[1] cafe\u0301[2]")).toMatchObject({ citedDocuments: [1, 2], unknownCitations: 0 });
  });

  it("keeps the space before a kept citation that follows a removed one", async () => {
    expect(await cite("foo [9][1] and bar [8] [2]")).toMatchObject({ answer: "foo [1] and bar [2]", citedDocuments: [1, 2], unknownCitations: 2 });
  });

  it("reads a citation after the start, whitespace, punctuation or another citation", async () => {
    expect(await cite("[3] first (see [1]), then.[2][9]")).toMatchObject({
      answer: "[3] first (see [1]), then.[2]", citedDocuments: [3, 1, 2], unknownCitations: 1
    });
  });
});

describe("synthesizeResponse simple-mode truncation", () => {
  const ab = [doc("aaaa", "a"), doc("bbbb", "b")];
  // "Q:q|C:" is 6 tokens; the context is "[1] aaaa\n\n[2] bbbb", so doc 2's "[2] " marker is context[10..13].
  const at = (maxInputTokens: number) => {
    const model = functionModel({ respond: () => "see [2]" });
    return synthesizeResponse("q", ab, base(model, { mode: "simple", maxInputTokens, citations: true }));
  };

  it("does not count a document as shown when the cut lands inside its number marker", async () => {
    for (const budget of [17, 18, 19, 20]) {
      expect(await at(budget)).toMatchObject({ answer: "see", sourceIds: [], citedDocuments: [], unknownCitations: 1 });
    }
  });

  it("counts a document as shown once its marker and some of its text fit", async () => {
    expect(await at(21)).toMatchObject({ answer: "see [2]", sourceIds: ["b"], citedDocuments: [2], unknownCitations: 0 });
  });
});
