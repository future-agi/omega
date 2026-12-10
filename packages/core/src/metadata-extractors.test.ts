import { beforeEach, describe, expect, it, vi } from "vitest";
import { functionModel, scriptedModel } from "./testing/scripted-model.js";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

type Module = typeof import("./metadata-extractors.js");
let mod: Module;
// Imported per test so that, before the module exists, every test fails by its own name.
beforeEach(async () => {
  mod = await import("./metadata-extractors.js");
});

const prompt = (request: ModelRequest): string => String(request.messages[0]?.content ?? "");

/** Answers each built-in extractor's fixed prompt; the excerpt text picks the answer. */
function router(answers: { title?: string; summary?: (text: string) => string; questions?: string; keywords?: string; schema?: string } = {}) {
  return functionModel({
    respond: (request) => {
      const text = prompt(request);
      if (text.startsWith("Give a short title")) return answers.title ?? "Billing Guide";
      if (text.startsWith("Summarize")) return (answers.summary ?? ((t: string) => `Summary of ${t.slice(t.lastIndexOf("\n") + 1, t.lastIndexOf("\n") + 12)}`))(text);
      if (text.startsWith("List") && text.includes("questions")) return answers.questions ?? "1. How do I cancel?\n2. Where is Billing?\n- How do I cancel?\n3. Can I get a refund?";
      if (text.startsWith("List") && text.includes("keywords")) return answers.keywords ?? "billing, cancel, Billing, refunds, plans";
      if (text.startsWith("Extract")) return answers.schema ?? "{\"product\":\"Pro\",\"year\":2024}";
      throw new Error("unexpected prompt");
    }
  });
}

function docs(): Doc[] {
  return [
    { id: "a1", pageContent: "Cancel a subscription from Billing.", metadata: { source: "billing.md" } },
    { id: "a2", pageContent: "Refunds are issued within 14 days.", metadata: { source: "billing.md" } },
    { id: "b1", pageContent: "Reset a password from Settings.", metadata: { source: "security.md" } },
    { id: "a3", pageContent: "Plans can be changed at any time.", metadata: { source: "billing.md" } }
  ];
}

describe("extractor output keys and caps", () => {
  it("titleExtractor writes document_title, grouped by source from the first N chunks", async () => {
    const model = functionModel({
      respond: (request) => prompt(request).includes("Reset a password") ? "Security Guide" : "\"Billing Guide\"\nextra line"
    });
    const result = await mod.extractMetadata(docs(), { model, extractors: [mod.titleExtractor({ nodes: 2 })] });
    expect(result.docs.map(doc => doc.metadata.document_title)).toEqual(["Billing Guide", "Billing Guide", "Security Guide", "Billing Guide"]);
    expect(result.calls).toBe(2);
    const billingPrompt = model.requests.map(prompt).find(text => text.includes("Cancel a subscription"))!;
    expect(billingPrompt).toContain("Refunds are issued");
    expect(billingPrompt).not.toContain("Plans can be changed");
    expect(result.failures).toEqual([]);
  });

  it("titleExtractor treats each document without a source as its own group", async () => {
    const model = router();
    const input: Doc[] = [{ pageContent: "One.", metadata: {} }, { pageContent: "Two.", metadata: {} }];
    const result = await mod.extractMetadata(input, { model, extractors: [mod.titleExtractor()] });
    expect(result.calls).toBe(2);
    expect(result.docs.every(doc => doc.metadata.document_title === "Billing Guide")).toBe(true);
  });

  it("caps each field at maxLength", async () => {
    const long = "x".repeat(5000);
    const model = router({ title: long, summary: () => long, questions: `${long}?\nShort?`, keywords: `${long}, ok` });
    const result = await mod.extractMetadata([docs()[0]!], {
      model,
      extractors: [
        mod.titleExtractor({ maxLength: 10 }), mod.summaryExtractor({ maxLength: 20 }),
        mod.questionsAnsweredExtractor({ questions: 2, maxLength: 5 }), mod.keywordExtractor({ keywords: 2, maxLength: 4 })
      ]
    });
    const metadata = result.docs[0]!.metadata;
    expect(metadata.document_title).toBe("x".repeat(10));
    expect(metadata.section_summary).toBe("x".repeat(20));
    expect(metadata.questions_this_excerpt_can_answer).toEqual(["xxxxx", "Short"]);
    expect(metadata.excerpt_keywords).toEqual(["xxxx", "ok"]);
  });

  it("default caps keep outputs bounded", async () => {
    const long = "y".repeat(50_000);
    const result = await mod.extractMetadata([docs()[0]!], { model: router({ summary: () => long }), extractors: [mod.summaryExtractor()] });
    expect(String(result.docs[0]!.metadata.section_summary).length).toBeLessThanOrEqual(2000);
  });

  it("questionsAnsweredExtractor strips numbering, deduplicates and keeps at most `questions`", async () => {
    const result = await mod.extractMetadata([docs()[0]!], { model: router(), extractors: [mod.questionsAnsweredExtractor({ questions: 2 })] });
    expect(result.docs[0]!.metadata.questions_this_excerpt_can_answer).toEqual(["How do I cancel?", "Where is Billing?"]);
  });

  it("keywordExtractor splits on commas, deduplicates ignoring case and keeps at most `keywords`", async () => {
    const result = await mod.extractMetadata([docs()[0]!], { model: router(), extractors: [mod.keywordExtractor({ keywords: 3 })] });
    expect(result.docs[0]!.metadata.excerpt_keywords).toEqual(["billing", "cancel", "refunds"]);
  });

  it("each extractor reports the keys it writes, and a custom key replaces the default", () => {
    expect(mod.titleExtractor().keys).toEqual(["document_title"]);
    expect(mod.summaryExtractor().keys).toEqual(["section_summary"]);
    expect(mod.summaryExtractor({ prevNext: true }).keys).toEqual(["section_summary", "prev_section_summary", "next_section_summary"]);
    expect(mod.questionsAnsweredExtractor().keys).toEqual(["questions_this_excerpt_can_answer"]);
    expect(mod.keywordExtractor({ key: "tags" }).keys).toEqual(["tags"]);
    expect(mod.schemaExtractor({ schema: { type: "object", properties: { a: { type: "string" } } } }).keys).toEqual(["a"]);
    expect(mod.schemaExtractor({ schema: { type: "object", properties: { a: { type: "string" } } }, key: "facts" }).keys).toEqual(["facts"]);
  });

  it("factories reject out-of-range options", async () => {
    expect(() => mod.questionsAnsweredExtractor({ questions: 11 })).toThrow(TypeError);
    expect(() => mod.questionsAnsweredExtractor({ questions: 0 })).toThrow(TypeError);
    expect(() => mod.keywordExtractor({ keywords: 21 })).toThrow(TypeError);
    expect(() => mod.titleExtractor({ nodes: 0 })).toThrow(TypeError);
    expect(() => mod.schemaExtractor({ schema: { type: "object", properties: { nested: { type: "object" } } } })).toThrow(TypeError);
    await expect(mod.extractMetadata([], { model: router(), extractors: [mod.titleExtractor()], concurrency: 9 })).rejects.toThrow(TypeError);
  });
});

describe("summaryExtractor prevNext", () => {
  it("adds the neighbours' summaries within the same source without extra calls", async () => {
    const model = router({ summary: text => `S:${text.slice(text.lastIndexOf("\n") + 1, text.lastIndexOf("\n") + 7)}` });
    const result = await mod.extractMetadata(docs(), { model, extractors: [mod.summaryExtractor({ prevNext: true })] });
    expect(result.calls).toBe(4);
    const [a1, a2, b1, a3] = result.docs.map(doc => doc.metadata);
    expect(a1).toMatchObject({ section_summary: "S:Cancel", next_section_summary: "S:Refund" });
    expect(a1).not.toHaveProperty("prev_section_summary");
    expect(a2).toMatchObject({ prev_section_summary: "S:Cancel", section_summary: "S:Refund" });
    // b1 interrupts the billing source, so a2 and a3 are not neighbours and b1 has none.
    expect(a2).not.toHaveProperty("next_section_summary");
    expect(b1).not.toHaveProperty("prev_section_summary");
    expect(b1).not.toHaveProperty("next_section_summary");
    expect(a3).not.toHaveProperty("prev_section_summary");
  });

  it("uses an existing section_summary as a neighbour's summary instead of calling the model", async () => {
    const input = docs().slice(0, 2);
    input[0]!.metadata.section_summary = "Existing";
    const model = router({ summary: () => "Fresh" });
    const result = await mod.extractMetadata(input, { model, extractors: [mod.summaryExtractor({ prevNext: true })] });
    expect(result.calls).toBe(1);
    expect(result.docs[1]!.metadata).toMatchObject({ prev_section_summary: "Existing", section_summary: "Fresh" });
    expect(result.docs[0]!.metadata).toMatchObject({ section_summary: "Existing", next_section_summary: "Fresh" });
  });
});

describe("schemaExtractor", () => {
  const schema = {
    type: "object",
    properties: { product: { type: "string", enum: ["Free", "Pro"] }, year: { type: "integer", minimum: 2000 } },
    required: ["product"]
  };

  it("merges validated fields, ignoring undeclared ones", async () => {
    const model = router({ schema: "```json\n{\"product\":\"Pro\",\"year\":2024,\"secret\":\"x\"}\n```" });
    const result = await mod.extractMetadata([docs()[0]!], { model, extractors: [mod.schemaExtractor({ schema })] });
    expect(result.docs[0]!.metadata).toEqual({ source: "billing.md", product: "Pro", year: 2024 });
    expect(result.failures).toEqual([]);
  });

  it("stores the object under `key` when given", async () => {
    const result = await mod.extractMetadata([docs()[0]!], { model: router(), extractors: [mod.schemaExtractor({ schema, key: "facts" })] });
    expect(result.docs[0]!.metadata.facts).toEqual({ product: "Pro", year: 2024 });
  });

  it("records invalid output as a failure and omits the fields", async () => {
    for (const reply of ["{\"product\":\"Enterprise\",\"year\":2024}", "{\"year\":1999,\"product\":\"Pro\"}", "not json", "[1,2]"]) {
      const result = await mod.extractMetadata([docs()[0]!], { model: router({ schema: reply }), extractors: [mod.schemaExtractor({ schema })] });
      expect(result.failures).toEqual([{ index: 0, extractor: "schema", code: "invalid_output" }]);
      expect(result.docs[0]!.metadata).toEqual({ source: "billing.md" });
    }
  });
});

describe("linear-time reply cleanup", () => {
  // A long run of quote, markdown or whitespace characters inside one line must not make cleanup quadratic.
  const RUN = 200_000;
  const fast = async (run: () => Promise<unknown>): Promise<number> => {
    const started = performance.now();
    await run();
    return performance.now() - started;
  };

  it("titleExtractor cleans a reply with a 200k-character run of quote and markdown characters quickly", async () => {
    const reply = `x${"*".repeat(RUN)}y`;
    let result: Awaited<ReturnType<Module["extractMetadata"]>> | undefined;
    const elapsed = await fast(async () => {
      result = await mod.extractMetadata([docs()[0]!], { model: router({ title: reply }), extractors: [mod.titleExtractor()] });
    });
    expect(elapsed).toBeLessThan(1000);
    // The reply is capped to maxLength (200) first, then the trailing markdown run is trimmed.
    expect(result!.docs[0]!.metadata.document_title).toBe("x");
  }, 300_000);

  it("keywordExtractor and questionsAnsweredExtractor clean a 200k-character run of whitespace and quotes quickly", async () => {
    const elapsed = await fast(async () => {
      const keywords = await mod.extractMetadata([docs()[0]!], { model: router({ keywords: `x${" ".repeat(RUN)}y, ok` }), extractors: [mod.keywordExtractor()] });
      expect(keywords.docs[0]!.metadata.excerpt_keywords).toEqual(["x", "ok"]);
      const questions = await mod.extractMetadata([docs()[0]!], { model: router({ questions: `Why${"\"".repeat(RUN)}?` }), extractors: [mod.questionsAnsweredExtractor()] });
      expect(questions.docs[0]!.metadata.questions_this_excerpt_can_answer).toEqual(["Why"]);
    });
    expect(elapsed).toBeLessThan(1000);
  }, 300_000);
});

describe("item budget: markers and quotes do not use up maxLength", () => {
  const run = async (extractor: ReturnType<Module["keywordExtractor"]>, answers: Parameters<typeof router>[0]) =>
    (await mod.extractMetadata([docs()[0]!], { model: router(answers), extractors: [extractor] })).docs[0]!.metadata;

  it("keywordExtractor keeps a numbered keyword's own text up to maxLength", async () => {
    const metadata = await run(mod.keywordExtractor({ maxLength: 8 }), { keywords: "1. billing, 2. cancellation" });
    expect(metadata.excerpt_keywords).toEqual(["billing", "cancella"]);
  });

  it("keywordExtractor with a tiny maxLength still keeps the decimal keywords that fit", async () => {
    const metadata = await run(mod.keywordExtractor({ maxLength: 2 }), { keywords: "1.5, 2.0" });
    expect(metadata.excerpt_keywords).toEqual(["1.", "2."]);
  });

  it("questionsAnsweredExtractor keeps a numbered question that fits maxLength whole", async () => {
    const metadata = await run(mod.questionsAnsweredExtractor({ maxLength: 20 }), { questions: "1. How do I cancel it?" });
    expect(metadata.questions_this_excerpt_can_answer).toEqual(["How do I cancel it?"]);
  });

  it("a numbered, quoted item exactly maxLength long survives whole", async () => {
    const question = `${"q".repeat(293)}?`;
    const metadata = await run(mod.questionsAnsweredExtractor({ maxLength: 294 }), { questions: `1. "${question}"\n- **${question}**` });
    expect(metadata.questions_this_excerpt_can_answer).toEqual([question]);
    const keyword = "k".repeat(64);
    const keywords = await run(mod.keywordExtractor(), { keywords: `- \u201c${keyword}\u201d, 2. \`${keyword}x\`` });
    expect(keywords.excerpt_keywords).toEqual([keyword]);
  });

  it("titleExtractor strips heading and emphasis marks before capping, so they do not use up maxLength", async () => {
    const title = async (reply: string, maxLength?: number) =>
      (await mod.extractMetadata([docs()[0]!], { model: router({ title: reply }), extractors: [mod.titleExtractor(maxLength === undefined ? {} : { maxLength })] })).docs[0]!.metadata.document_title;
    expect(await title(`${"#".repeat(200)} Billing Guide`)).toBe("Billing Guide");
    expect(await title(`${"*".repeat(250)}Real title`)).toBe("Real title");
    expect(await title("## **\"Billing Guide\"**", 10)).toBe("Billing Gu");
  });

  it("an item after a long earlier item in the same reply is still kept", async () => {
    const metadata = await run(mod.keywordExtractor({ keywords: 2, maxLength: 4 }), { keywords: `${"x".repeat(60_000)}, ok` });
    expect(metadata.excerpt_keywords).toEqual(["xxxx", "ok"]);
  });

  it("with a very large maxLength, cleanup of 200k-character runs stays linear and keeps the exact text", async () => {
    const RUN = 200_000;
    const started = performance.now();
    const titled = await mod.extractMetadata([docs()[0]!], { model: router({ title: `x${"*".repeat(RUN)}y` }), extractors: [mod.titleExtractor({ maxLength: 1_000_000 })] });
    expect(titled.docs[0]!.metadata.document_title).toBe(`x${"*".repeat(RUN)}y`);
    const keywords = await run(mod.keywordExtractor({ maxLength: 1_000_000 }), { keywords: `x${" ".repeat(RUN)}y, ok` });
    expect(keywords.excerpt_keywords).toEqual([`x${" ".repeat(RUN)}y`, "ok"]);
    const questions = await run(mod.questionsAnsweredExtractor({ maxLength: 1_000_000 }), { questions: `Why${"\"".repeat(RUN)}?` });
    expect(questions.questions_this_excerpt_can_answer).toEqual([`Why${"\"".repeat(RUN)}?`]);
    expect(performance.now() - started).toBeLessThan(1000);
  }, 300_000);
});

describe("review regressions", () => {
  it("schemaExtractor caps string values and array items, and reads the first JSON object after a citation", async () => {
    const schema = { type: "object", properties: { name: { type: "string" }, tags: { type: "array", items: { type: "string" } } } };
    const tags = Array.from({ length: 150 }, (_, index) => `tag-${index}-long`);
    const reply = `See [1]. ${JSON.stringify({ name: "abcdefghij", tags })}`;
    const result = await mod.extractMetadata([docs()[0]!], { model: router({ schema: reply }), extractors: [mod.schemaExtractor({ schema, maxLength: 4 })] });
    expect(result.failures).toEqual([]);
    expect(result.docs[0]!.metadata.name).toBe("abcd");
    const kept = result.docs[0]!.metadata.tags as string[];
    expect(kept).toHaveLength(100);
    expect(kept.every(tag => tag === "tag-")).toBe(true);
  });

  it("prevNext writes no neighbour keys on a chunk whose own summary failed", async () => {
    const input: Doc[] = ["Zero", "One", "Two"].map(text => ({ pageContent: text, metadata: { source: "a" } }));
    const model = router({ summary: text => text.endsWith("One") ? "   " : `S:${text.slice(text.lastIndexOf("\n") + 1)}` });
    const result = await mod.extractMetadata(input, { model, extractors: [mod.summaryExtractor({ prevNext: true })] });
    expect(result.failures).toEqual([{ index: 1, extractor: "summary", code: "empty_output" }]);
    expect(result.docs[1]!.metadata).toEqual({ source: "a" });
    expect(result.docs[0]!.metadata).toEqual({ source: "a", section_summary: "S:Zero" });
    expect(result.docs[2]!.metadata).toEqual({ source: "a", section_summary: "S:Two" });
  });

  it("prevNext groups neighbours by the input source, not by a source an earlier extractor wrote", async () => {
    const input: Doc[] = [{ pageContent: "Zero", metadata: {} }, { pageContent: "One", metadata: {} }];
    let n = 0;
    const model = router({ schema: "", summary: text => `S:${text.slice(text.lastIndexOf("\n") + 1)}` });
    const sourceWriter = functionModel({
      respond: (request) => prompt(request).startsWith("Extract") ? `{"source":"s${n++}"}` : model.generate(request)
    });
    const result = await mod.extractMetadata(input, {
      model: sourceWriter, concurrency: 1,
      extractors: [mod.schemaExtractor({ schema: { type: "object", properties: { source: { type: "string" } } } }), mod.summaryExtractor({ prevNext: true })]
    });
    expect(result.docs[0]!.metadata).toMatchObject({ source: "s0", next_section_summary: "S:One" });
    expect(result.docs[1]!.metadata).toMatchObject({ source: "s1", prev_section_summary: "S:Zero" });
  });

  it("starts no model call after a failFast failure, even with calls queued at higher concurrency", async () => {
    const model = functionModel({ respond: () => new Error("boom") });
    await expect(mod.extractMetadata(docs(), { model, extractors: [mod.keywordExtractor()], failFast: true, concurrency: 1 }))
      .rejects.toBeInstanceOf(mod.MetadataExtractionError);
    expect(model.calls).toBe(1);
    const controller = new AbortController();
    const aborting = functionModel({ respond: () => { controller.abort(new Error("stop")); return "alpha"; } });
    await expect(mod.extractMetadata(docs(), { model: aborting, extractors: [mod.keywordExtractor()], concurrency: 4, signal: controller.signal }))
      .rejects.toThrow("stop");
    expect(aborting.calls).toBe(1);
  });
});

describe("batch behaviour", () => {
  it("never overwrites existing metadata by default, and skips calls it does not need", async () => {
    const input = docs().slice(0, 1);
    input[0]!.metadata.excerpt_keywords = ["kept"];
    const model = router();
    const result = await mod.extractMetadata(input, { model, extractors: [mod.keywordExtractor(), mod.questionsAnsweredExtractor()] });
    expect(result.docs[0]!.metadata.excerpt_keywords).toEqual(["kept"]);
    expect(result.calls).toBe(1);
    const again = await mod.extractMetadata(input, { model, extractors: [mod.keywordExtractor()], overwrite: true });
    expect(again.docs[0]!.metadata.excerpt_keywords).toEqual(["billing", "cancel", "refunds", "plans"]);
  });

  it("does not mutate the input documents and returns copies", async () => {
    const input = docs();
    const before = structuredClone(input);
    const result = await mod.extractMetadata(input, { model: router(), extractors: [mod.titleExtractor(), mod.keywordExtractor()] });
    expect(input).toEqual(before);
    expect(result.docs[0]).not.toBe(input[0]);
    expect(result.docs[0]!.metadata).not.toBe(input[0]!.metadata);
    expect(result.docs.map(doc => doc.id)).toEqual(["a1", "a2", "b1", "a3"]);
  });

  it("bounds in-flight model calls by concurrency", async () => {
    let inFlight = 0;
    let peak = 0;
    const model: ModelProvider = {
      id: "slow",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise(resolve => setTimeout(resolve, 5));
        inFlight -= 1;
        return { content: "alpha, beta" };
      }
    };
    const many = Array.from({ length: 12 }, (_, index): Doc => ({ pageContent: `Doc ${index}`, metadata: {} }));
    const result = await mod.extractMetadata(many, { model, extractors: [mod.keywordExtractor()], concurrency: 3 });
    expect(result.calls).toBe(12);
    expect(peak).toBe(3);
    peak = 0;
    await mod.extractMetadata(many, { model, extractors: [mod.keywordExtractor()] });
    expect(peak).toBe(2);
  });

  it("sums usage across calls", async () => {
    const model = scriptedModel({ turns: [
      { content: "a, b", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } },
      { content: "c, d", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } }
    ] });
    const result = await mod.extractMetadata(docs().slice(0, 2), { model, extractors: [mod.keywordExtractor()], concurrency: 1 });
    expect(result.usage).toEqual({ inputTokens: 15, outputTokens: 3, totalTokens: 18 });
  });

  it("stops at maxCalls and records the rest as max_calls failures", async () => {
    const model = router();
    const result = await mod.extractMetadata(docs(), { model, extractors: [mod.keywordExtractor()], maxCalls: 2, concurrency: 1 });
    expect(model.calls).toBe(2);
    expect(result.calls).toBe(2);
    expect(result.failures).toEqual([
      { index: 2, extractor: "keywords", code: "max_calls" },
      { index: 3, extractor: "keywords", code: "max_calls" }
    ]);
    expect(result.docs[2]!.metadata).not.toHaveProperty("excerpt_keywords");
  });

  it("records per-document model failures without aborting the batch", async () => {
    const model = functionModel({
      respond: (request) => prompt(request).includes("Refunds") ? new Error("provider exploded: Refunds are issued") : prompt(request).includes("Reset") ? "" : "alpha"
    });
    const result = await mod.extractMetadata(docs(), { model, extractors: [mod.keywordExtractor()] });
    expect(result.failures).toEqual([
      { index: 1, extractor: "keywords", code: "model_failed" },
      { index: 2, extractor: "keywords", code: "empty_output" }
    ]);
    expect(result.docs[0]!.metadata.excerpt_keywords).toEqual(["alpha"]);
    expect(result.docs[3]!.metadata.excerpt_keywords).toEqual(["alpha"]);
  });

  it("failFast rejects with a payload-free MetadataExtractionError", async () => {
    const model = functionModel({ respond: () => new Error("provider exploded: Cancel a subscription") });
    const error = await mod.extractMetadata(docs(), { model, extractors: [mod.keywordExtractor()], failFast: true, concurrency: 1 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(mod.MetadataExtractionError);
    const typed = error as InstanceType<Module["MetadataExtractionError"]>;
    expect(typed).toMatchObject({ code: "model_failed", extractor: "keywords", index: 0, calls: 1 });
    expect(typed.message).not.toContain("Cancel");
    expect(typed.message).not.toContain("exploded");
    expect(typed.cause).toBeUndefined();
    expect(model.calls).toBe(1);
  });

  it("honours abort: rejects with the signal's reason and starts no further calls", async () => {
    const controller = new AbortController();
    const model = functionModel({
      respond: async () => {
        controller.abort(new Error("stop"));
        return "alpha";
      }
    });
    await expect(mod.extractMetadata(docs(), { model, extractors: [mod.keywordExtractor()], concurrency: 1, signal: controller.signal }))
      .rejects.toThrow("stop");
    expect(model.calls).toBe(1);
    const pre = new AbortController();
    pre.abort(new Error("early"));
    const idle = router();
    await expect(mod.extractMetadata(docs(), { model: idle, extractors: [mod.keywordExtractor()], signal: pre.signal })).rejects.toThrow("early");
    expect(idle.calls).toBe(0);
  });

  it("an abort interrupts a hanging model call", async () => {
    const controller = new AbortController();
    const model: ModelProvider = { id: "hang", supports: ["text"], generate: () => new Promise<ModelResponse>(() => {}) };
    const pending = mod.extractMetadata(docs(), { model, extractors: [mod.keywordExtractor()], signal: controller.signal });
    setTimeout(() => controller.abort(new Error("cancelled")), 5);
    await expect(pending).rejects.toThrow("cancelled");
  });

  it("rejects an extractor that was not made by a factory", async () => {
    const forged = { kind: "keywords", keys: ["excerpt_keywords"] } as unknown as ReturnType<Module["keywordExtractor"]>;
    await expect(mod.extractMetadata(docs(), { model: router(), extractors: [forged] })).rejects.toThrow(TypeError);
  });

  it("rejects two extractors that write the same key", async () => {
    await expect(mod.extractMetadata(docs(), { model: router(), extractors: [mod.keywordExtractor(), mod.keywordExtractor()] })).rejects.toThrow(TypeError);
  });
});

describe("end to end", () => {
  it("extracted metadata is filterable through the InMemoryVectorStore filter", async () => {
    const embedder = {
      dimensions: 2,
      embedBatch: vi.fn(async (texts: string[]) => texts.map(text => [text.length, 1]))
    };
    const model = functionModel({
      respond: (request) => prompt(request).includes("Reset a password") ? "Security Guide" : "Billing Guide"
    });
    const { docs: enriched } = await mod.extractMetadata(docs(), { model, extractors: [mod.titleExtractor()] });
    const store = new InMemoryVectorStore({ embedder });
    await store.addDocuments(enriched);
    const found = await store.similaritySearch("password", 10, { document_title: "Security Guide" });
    expect(found.map(doc => doc.id)).toEqual(["b1"]);
    const billing = await store.similaritySearch("billing", 10, { document_title: "Billing Guide" });
    expect(billing.map(doc => doc.id).sort()).toEqual(["a1", "a2", "a3"]);
  });
});
