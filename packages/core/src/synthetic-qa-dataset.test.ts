import { describe, expect, it, vi } from "vitest";
import type { Doc } from "./vector-store.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Each test loads the module itself, so a missing module fails every test by name.
const load = () => import("./synthetic-qa-dataset.js");

type Kind = "question" | "multiContext" | "critique" | "answer";
type Reply = string | Error;
type Handlers = Partial<Record<Kind, (prompt: string, index: number) => Reply>>;

const promptOf = (request: ModelRequest): string => {
  const content = request.messages[0]?.content;
  return typeof content === "string" ? content : "";
};

/** The number the prompt asks for on its `Count: N` line. */
function countOf(prompt: string): number {
  const line = prompt.split("\n").find((entry) => entry.startsWith("Count: "));
  return Number(line?.slice("Count: ".length));
}

/** A provider that replies by which SYNTHETIC_QA_PROMPTS entry starts the prompt, and records every request. */
async function fake(handlers: Handlers = {}, onCall?: (kind: Kind, index: number) => void) {
  const { SYNTHETIC_QA_PROMPTS } = await load();
  const requests: ModelRequest[] = [];
  const kinds: Kind[] = [];
  let questionNumber = 0;
  const kindOf = (prompt: string): Kind => {
    for (const kind of ["question", "multiContext", "critique", "answer"] as const) {
      if (prompt.startsWith(SYNTHETIC_QA_PROMPTS[kind])) return kind;
    }
    throw new Error("unrecognised prompt");
  };
  const defaults: Required<Handlers> = {
    question: (prompt) => JSON.stringify({ questions: Array.from({ length: countOf(prompt) }, () => `Question number ${++questionNumber}?`) }),
    multiContext: (prompt) => JSON.stringify({ questions: Array.from({ length: countOf(prompt) }, () => `Question number ${++questionNumber}?`) }),
    critique: () => '{"score":5}',
    answer: () => '{"answer":"A grounded answer."}'
  };
  const generate = vi.fn(async (request: ModelRequest): Promise<ModelResponse> => {
    const prompt = promptOf(request);
    const kind = kindOf(prompt);
    requests.push(request);
    kinds.push(kind);
    onCall?.(kind, requests.length - 1);
    const reply = (handlers[kind] ?? defaults[kind])(prompt, requests.length - 1);
    if (reply instanceof Error) throw reply;
    return { content: reply, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  });
  const model: ModelProvider = { id: "qa-fixture", supports: ["text"], generate };
  return { model, requests, kinds, generate };
}

const A: Doc = { id: "a", pageContent: "Refunds are issued within 14 days.", metadata: { source: "policy" } };
const B: Doc = { id: "b", pageContent: "Shipping takes 3 days.", metadata: { source: "shipping" } };
const C: Doc = { id: "c", pageContent: "Refunds exclude gift cards.", metadata: { source: "policy" } };

describe("generateSyntheticQaDataset", () => {
  it("generates questionsPerChunk questions per chunk with the chunk id as source", async () => {
    const { generateSyntheticQaDataset } = await load();
    const { model, generate } = await fake();
    const result = await generateSyntheticQaDataset([A, B, C], { model, questionTypes: ["simple"], questionsPerChunk: 2, critique: false, includeReferenceAnswer: false });
    expect(result.examples).toHaveLength(6);
    expect(result.examples.map((example) => example.sourceIds)).toEqual([["a"], ["a"], ["b"], ["b"], ["c"], ["c"]]);
    expect(new Set(result.examples.map((example) => example.id)).size).toBe(6);
    expect(result.calls).toBe(3);
    expect(generate).toHaveBeenCalledTimes(3);
    expect(result.stats).toEqual({ questions: 6, droppedByCritique: 0, duplicates: 0, invalid: 0, truncatedChunks: 0 });
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 3, totalTokens: 6 });
    expect(result.failures).toEqual([]);
  });

  it("each example carries its context text and a reference answer by default", async () => {
    const { generateSyntheticQaDataset } = await load();
    const { model, generate } = await fake();
    const result = await generateSyntheticQaDataset([A, B], { model, questionTypes: ["simple"], questionsPerChunk: 1 });
    expect(result.examples).toHaveLength(2);
    expect(result.examples[0]).toMatchObject({ contexts: [A.pageContent], sourceIds: ["a"], questionType: "simple", referenceAnswer: "A grounded answer.", critiqueScore: 5 });
    expect(result.examples[1]?.contexts).toEqual([B.pageContent]);
    expect(result.calls).toBe(6);
    expect(generate).toHaveBeenCalledTimes(6);
  });

  it("includeReferenceAnswer false skips the answer call", async () => {
    const { generateSyntheticQaDataset } = await load();
    const { model, kinds } = await fake();
    const result = await generateSyntheticQaDataset([A, B], { model, questionTypes: ["simple"], questionsPerChunk: 1, includeReferenceAnswer: false });
    expect(kinds).not.toContain("answer");
    expect(result.examples).toHaveLength(2);
    for (const example of result.examples) expect("referenceAnswer" in example).toBe(false);
  });

  it("critique drops questions below minCritiqueScore before any answer call", async () => {
    const { generateSyntheticQaDataset } = await load();
    const { model, requests, kinds } = await fake({
      question: () => '{"questions":["good question?","bad question?"]}',
      critique: (prompt) => (prompt.includes("bad question?") ? '{"score":2}' : '{"score":4}')
    });
    const result = await generateSyntheticQaDataset([A], { model, questionTypes: ["simple"], questionsPerChunk: 2, minCritiqueScore: 3 });
    expect(result.examples.map((example) => example.question)).toEqual(["good question?"]);
    expect(result.examples[0]?.critiqueScore).toBe(4);
    expect(result.stats.droppedByCritique).toBe(1);
    expect(kinds.filter((kind) => kind === "critique")).toHaveLength(2);
    const answers = requests.filter((_, index) => kinds[index] === "answer");
    expect(answers).toHaveLength(1);
    expect(promptOf(answers[0]!)).toContain("good question?");
    expect(answers.map(promptOf).join("\n")).not.toContain("bad question?");
  });

  it("critique false keeps every question and sends no critique call", async () => {
    const { generateSyntheticQaDataset } = await load();
    const { model, kinds } = await fake({ critique: () => '{"score":1}' });
    const result = await generateSyntheticQaDataset([A], { model, questionTypes: ["simple"], questionsPerChunk: 2, critique: false });
    expect(kinds).not.toContain("critique");
    expect(result.examples).toHaveLength(2);
    for (const example of result.examples) expect("critiqueScore" in example).toBe(false);
    expect(result.stats.droppedByCritique).toBe(0);
  });

  it("multi_context pairs a chunk with the next chunk of the same source", async () => {
    const { generateSyntheticQaDataset, SYNTHETIC_QA_PROMPTS } = await load();
    const { model, requests } = await fake();
    const result = await generateSyntheticQaDataset([A, B, C], { model, questionTypes: ["multi_context"], questionsPerChunk: 1, critique: false, includeReferenceAnswer: false });
    // a and c share a source; b has no partner of its own source, so the next chunk in input order (c) is used.
    expect(result.examples.map((example) => example.sourceIds)).toEqual([["a", "c"], ["b", "c"], ["c", "a"]]);
    expect(result.examples[0]?.contexts).toEqual([A.pageContent, C.pageContent]);
    expect(result.examples.every((example) => example.questionType === "multi_context")).toBe(true);
    for (const request of requests) expect(promptOf(request).startsWith(SYNTHETIC_QA_PROMPTS.multiContext)).toBe(true);
    expect(promptOf(requests[0]!)).toContain(A.pageContent);
    expect(promptOf(requests[0]!)).toContain(C.pageContent);

    // With one chunk there is no partner: the slot falls back to a simple question.
    const single = await fake();
    const alone = await generateSyntheticQaDataset([A], { model: single.model, questionTypes: ["multi_context"], questionsPerChunk: 1, critique: false, includeReferenceAnswer: false });
    expect(alone.examples.map((example) => [example.questionType, example.sourceIds])).toEqual([["simple", ["a"]]]);
    expect(promptOf(single.requests[0]!).startsWith(SYNTHETIC_QA_PROMPTS.question)).toBe(true);
  });

  it("question types are assigned from seed with no randomness", async () => {
    const { generateSyntheticQaDataset } = await load();
    const run = async () => {
      const { model, generate } = await fake();
      const result = await generateSyntheticQaDataset([A, B], { model, questionsPerChunk: 2, seed: 1, critique: false, includeReferenceAnswer: false });
      return { result, calls: generate.mock.calls.length };
    };
    const first = await run();
    // Slot k of chunk i gets types[(i * 2 + k + 1) % 3]: chunk a reasoning, multi_context; chunk b simple, reasoning.
    expect(first.result.examples.map((example) => [example.sourceIds, example.questionType])).toEqual([
      [["a"], "reasoning"],
      [["a", "b"], "multi_context"],
      [["b"], "simple"],
      [["b"], "reasoning"]
    ]);
    expect(first.calls).toBe(4);
    const second = await run();
    expect(second.result.examples).toEqual(first.result.examples);
  });

  it("dedupe drops repeated questions across chunks", async () => {
    const { generateSyntheticQaDataset } = await load();
    const replies = ["What is the refund window?", "what  is the refund\twindow?"];
    const make = () => {
      let next = 0;
      return fake({ question: () => JSON.stringify({ questions: [replies[next++]] }) });
    };
    const on = await make();
    const kept = await generateSyntheticQaDataset([A, B], { model: on.model, questionTypes: ["simple"], questionsPerChunk: 1, critique: false });
    expect(kept.examples.map((example) => example.question)).toEqual(["What is the refund window?"]);
    expect(kept.stats.duplicates).toBe(1);
    expect(on.kinds.filter((kind) => kind === "answer")).toHaveLength(1);

    const off = await make();
    const all = await generateSyntheticQaDataset([A, B], { model: off.model, questionTypes: ["simple"], questionsPerChunk: 1, critique: false, dedupe: false });
    expect(all.examples).toHaveLength(2);
    expect(all.stats.duplicates).toBe(0);
  });

  it("an over-long or non-JSON reply records invalid_output with no payload", async () => {
    const { generateSyntheticQaDataset } = await load();
    const { model } = await fake({
      question: (_prompt, index) => (index === 0 ? `{"questions":["${"x".repeat(200)}"]}` : "sorry, SECRET-REPLY is not json")
    });
    const result = await generateSyntheticQaDataset([A, B], { model, questionTypes: ["simple"], questionsPerChunk: 1, maxReplyChars: 100 });
    expect(result.examples).toEqual([]);
    expect(result.failures).toEqual([
      { code: "invalid_output", stage: "question", index: 0 },
      { code: "invalid_output", stage: "question", index: 1 }
    ]);
    const text = JSON.stringify(result);
    expect(text).not.toContain("SECRET-REPLY");
    expect(text).not.toContain(A.pageContent);
    expect(text).not.toContain("xxxxxxxx");
  });

  it("stops at maxCalls with max_calls and an aborted signal stops before the next call", async () => {
    const { generateSyntheticQaDataset } = await load();
    const budget = await fake();
    const limited = await generateSyntheticQaDataset([A, B, C], { model: budget.model, questionTypes: ["simple"], questionsPerChunk: 1, critique: false, includeReferenceAnswer: false, concurrency: 1, maxCalls: 2 });
    expect(limited.calls).toBe(2);
    expect(budget.generate).toHaveBeenCalledTimes(2);
    expect(limited.examples).toHaveLength(2);
    expect(limited.failures).toEqual([{ code: "max_calls", stage: "question", index: 2 }]);

    const controller = new AbortController();
    const reason = new Error("stop now");
    const aborting = await fake({}, () => controller.abort(reason));
    await expect(
      generateSyntheticQaDataset([A, B, C], { model: aborting.model, questionTypes: ["simple"], questionsPerChunk: 1, concurrency: 1, signal: controller.signal })
    ).rejects.toBe(reason);
    expect(aborting.generate).toHaveBeenCalledTimes(1);

    const before = new AbortController();
    before.abort(reason);
    const untouched = await fake();
    await expect(generateSyntheticQaDataset([A], { model: untouched.model, signal: before.signal })).rejects.toBe(reason);
    expect(untouched.generate).not.toHaveBeenCalled();
  });

  it("failFast rejects with the first SyntheticQaError", async () => {
    const { generateSyntheticQaDataset, SyntheticQaError } = await load();
    const failing = await fake({ question: () => new Error("boom-secret") });
    const caught = await generateSyntheticQaDataset([A, B], { model: failing.model, questionTypes: ["simple"], concurrency: 1, failFast: true }).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(SyntheticQaError);
    const error = caught as InstanceType<typeof SyntheticQaError>;
    expect(error).toMatchObject({ name: "SyntheticQaError", code: "model_failed", stage: "question", index: 0, calls: 1 });
    expect(error.message).not.toContain("boom-secret");
    expect("cause" in error).toBe(false);
    expect(failing.generate).toHaveBeenCalledTimes(1);

    const lenient = await fake({ question: (_prompt, index) => (index === 0 ? new Error("boom-secret") : '{"questions":["Fine?"]}') });
    const result = await generateSyntheticQaDataset([A, B], { model: lenient.model, questionTypes: ["simple"], questionsPerChunk: 1, critique: false, includeReferenceAnswer: false, concurrency: 1 });
    expect(result.failures).toEqual([{ code: "model_failed", stage: "question", index: 0 }]);
    expect(result.examples).toHaveLength(1);
  });

  it("a non-boolean includeReferenceAnswer, critique, dedupe or failFast throws a TypeError naming the option, not its value", async () => {
    const { generateSyntheticQaDataset } = await load();
    const { model, generate } = await fake();
    for (const key of ["includeReferenceAnswer", "critique", "dedupe", "failFast"]) {
      for (const value of ["yes-VALUE", 1, 0, null]) {
        const caught = await generateSyntheticQaDataset([A], { model, [key]: value } as never).catch((error: unknown) => error);
        expect(caught).toBeInstanceOf(TypeError);
        expect((caught as TypeError).message).toBe(`generateSyntheticQaDataset: ${key} must be true or false.`);
      }
    }
    expect(generate).not.toHaveBeenCalled();
  });

  it("is exported from the package root", async () => {
    const root = await import("./index.js");
    const mod = await load();
    expect(root.generateSyntheticQaDataset).toBe(mod.generateSyntheticQaDataset);
    expect(root.syntheticQaToRetrievalPairs).toBe(mod.syntheticQaToRetrievalPairs);
    expect(root.syntheticQaToJsonl).toBe(mod.syntheticQaToJsonl);
    expect(root.SyntheticQaError).toBe(mod.SyntheticQaError);
    expect(root.SYNTHETIC_QA_PROMPTS).toBe(mod.SYNTHETIC_QA_PROMPTS);
  }, 60_000); // imports the whole package root: slow on a loaded host

  it("out-of-range questionsPerChunk, maxChunks or minCritiqueScore throws invalid_option", async () => {
    const { generateSyntheticQaDataset } = await load();
    const { model, generate } = await fake();
    const bad: Record<string, unknown>[] = [
      { questionsPerChunk: 0 },
      { questionsPerChunk: 11 },
      { questionsPerChunk: 1.5 },
      { maxChunks: 0 },
      { maxChunks: 10001 },
      { minCritiqueScore: 0 },
      { minCritiqueScore: 6 },
      { minCritiqueScore: 2.5 },
      { questionTypes: [] },
      { questionTypes: ["simple", "simple"] },
      { questionTypes: ["other"] }
    ];
    for (const options of bad) {
      await expect(generateSyntheticQaDataset([A], { model, ...options } as never), JSON.stringify(options)).rejects.toMatchObject({ code: "invalid_option", stage: "options" });
    }
    await expect(generateSyntheticQaDataset([A, B, C], { model, maxChunks: 2 })).rejects.toMatchObject({ code: "too_large", index: -1, calls: 0 });
    expect(generate).not.toHaveBeenCalled();
  });

  it("ignores options inherited from an Object.create base", async () => {
    const { generateSyntheticQaDataset } = await load();
    const { model, kinds } = await fake();
    const base = { questionsPerChunk: 99, critique: false, includeReferenceAnswer: false, maxCalls: 1, questionTypes: ["other"] };
    const options = Object.assign(Object.create(base) as object, { model, questionTypes: ["simple"] });
    const result = await generateSyntheticQaDataset([A], options as never);
    // Defaults apply: two questions per chunk, critique and answer both on.
    expect(result.examples).toHaveLength(2);
    expect(kinds.filter((kind) => kind === "critique")).toHaveLength(2);
    expect(kinds.filter((kind) => kind === "answer")).toHaveLength(2);
    expect(result.failures).toEqual([]);
  });

  it("sends only chunk text to the model, never metadata", async () => {
    const { generateSyntheticQaDataset } = await load();
    const withMetadata: Doc = { id: "id-MARKER", pageContent: "Plain chunk text one.", metadata: { source: "src-MARKER", secret: "METADATA-MARKER" } };
    const other: Doc = { pageContent: "Plain chunk text two.", metadata: { source: "src-MARKER", note: "METADATA-MARKER" } };
    const { model, requests } = await fake();
    const result = await generateSyntheticQaDataset([withMetadata, other], { model, modelId: "qa-model-x" });
    expect(requests.length).toBeGreaterThan(4);
    for (const request of requests) {
      expect(promptOf(request)).not.toContain("MARKER");
      expect(request.agent.model).toBe("qa-model-x");
      expect(request.tools).toEqual([]);
      expect(request.modalities).toEqual(["text"]);
      expect(request.messages).toHaveLength(1);
      expect(request.messages[0]?.role).toBe("user");
    }
    expect(requests.map(promptOf).join("\n")).toContain("Plain chunk text one.");
    // A chunk without an id is identified by the hash of its text.
    const hashed = result.examples.flatMap((example) => example.sourceIds).filter((id) => id !== "id-MARKER");
    expect(hashed.length).toBeGreaterThan(0);
    for (const id of hashed) expect(id).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("retrieval pairs and jsonl map each example to its source chunks", async () => {
    const { generateSyntheticQaDataset, syntheticQaToRetrievalPairs, syntheticQaToJsonl } = await load();
    const { model } = await fake();
    const result = await generateSyntheticQaDataset([A, B, C], { model, questionTypes: ["simple", "multi_context"], questionsPerChunk: 2, critique: false });
    expect(result.examples.length).toBeGreaterThan(3);
    const pairs = syntheticQaToRetrievalPairs(result.examples);
    expect(Object.keys(pairs.queries)).toHaveLength(result.examples.length);
    for (const example of result.examples) {
      expect(pairs.queries[example.id]).toBe(example.question);
      expect(pairs.relevantDocs[example.id]).toEqual(example.sourceIds);
      example.sourceIds.forEach((sourceId, index) => expect(pairs.corpus[sourceId]).toBe(example.contexts[index]));
    }
    expect(pairs.corpus).toEqual({ a: A.pageContent, b: B.pageContent, c: C.pageContent });

    const jsonl = syntheticQaToJsonl(result.examples);
    expect(jsonl.endsWith("\n")).toBe(true);
    const lines = jsonl.split("\n").slice(0, -1);
    expect(lines).toHaveLength(result.examples.length);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual(JSON.parse(JSON.stringify(result.examples)));
    expect(syntheticQaToJsonl([])).toBe("");
  });
});
