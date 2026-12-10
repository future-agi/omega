import { expect, test } from "vitest";
import type { RetrieverDocument } from "./compression-retriever.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Loaded inside each test rather than imported, so a missing or broken module fails every test by name.
const load = () => import("./llm-document-compressors.js");
type Module = Awaited<ReturnType<typeof load>>;

const userText = (request: ModelRequest): string => String(request.messages[1]?.content ?? "");

function docs(...texts: string[]): RetrieverDocument[] {
  return texts.map((pageContent, i) => ({ id: `doc-${i}`, pageContent, metadata: { source: `file-${i}.txt`, owner: "ada" } }));
}

/** A fake provider that records each request and answers with `reply(request, callNumber)`. */
function fakeProvider(reply: (request: ModelRequest, call: number) => string | ModelResponse | Promise<string | ModelResponse>) {
  const requests: ModelRequest[] = [];
  let active = 0;
  let peak = 0;
  const provider: ModelProvider = {
    id: "fake-compressor-model",
    supports: ["text"],
    async generate(request) {
      requests.push(request);
      active += 1;
      peak = Math.max(peak, active);
      try {
        const answer = await reply(request, requests.length);
        return typeof answer === "string" ? { content: answer } : answer;
      } finally {
        active -= 1;
      }
    }
  };
  return { provider, requests, peak: () => peak };
}

const failure = async (work: Promise<unknown>) => (await work.then(() => undefined, (e: unknown) => e)) as InstanceType<Module["LlmCompressionError"]>;

test("extractor keeps only the query-relevant text and preserves id and metadata", async () => {
  const m = await load();
  const { provider, requests } = fakeProvider(() => "Refunds take 14 days.");
  const input = docs("Welcome to the store.\nRefunds take 14 days.\nContact sales.");
  const out = await m.createLlmChainExtractor({ provider }).compress(input, "How long do refunds take?");
  expect(out).toEqual([{ id: "doc-0", pageContent: "Refunds take 14 days.", metadata: { source: "file-0.txt", owner: "ada" } }]);
  expect(out[0]).not.toBe(input[0]);
  expect(out[0]!.metadata).not.toBe(input[0]!.metadata);
  expect(input[0]!.pageContent).toContain("Contact sales.");
  expect(requests[0]!.agent.model).toBe("fake-compressor-model");
  expect(requests[0]!.tools).toEqual([]);
  expect(userText(requests[0]!)).toContain("How long do refunds take?");
});

test("extractor drops a document when the model answers NO_OUTPUT", async () => {
  const m = await load();
  expect(m.LLM_NO_OUTPUT).toBe("NO_OUTPUT");
  const { provider } = fakeProvider((request) => (userText(request).includes("keep me") ? "keep me" : "  NO_OUTPUT \n"));
  const out = await m.createLlmChainExtractor({ provider }).compress(docs("drop this", "keep me", "and this"), "q");
  expect(out.map((d) => d.id)).toEqual(["doc-1"]);
  const empty = fakeProvider(() => "   ");
  expect(await m.createLlmChainExtractor({ provider: empty.provider }).compress(docs("x"), "q")).toEqual([]);
});

test("extractor with verbatimOnly drops lines not in the source and false keeps them", async () => {
  const m = await load();
  const source = "Alpha is first.\nBeta is second.";
  const { provider } = fakeProvider(() => "Alpha is first.\n  \nInvented line.\nBeta is second.");
  const strict = await m.createLlmChainExtractor({ provider }).compress(docs(source), "q");
  expect(strict[0]!.pageContent).toBe("Alpha is first.\nBeta is second.");
  const explicit = await m.createLlmChainExtractor({ provider, verbatimOnly: true }).compress(docs(source), "q");
  expect(explicit[0]!.pageContent).toBe("Alpha is first.\nBeta is second.");
  const loose = await m.createLlmChainExtractor({ provider, verbatimOnly: false }).compress(docs(source), "q");
  expect(loose[0]!.pageContent).toBe("Alpha is first.\n  \nInvented line.\nBeta is second.".trim());
  const none = fakeProvider(() => "Nothing from the source.");
  expect(await m.createLlmChainExtractor({ provider: none.provider }).compress(docs(source), "q")).toEqual([]);
  expect((await m.createLlmChainExtractor({ provider: none.provider, verbatimOnly: false }).compress(docs(source), "q"))[0]!.pageContent).toBe("Nothing from the source.");
});

test("filter keeps YES documents and drops NO documents in input order", async () => {
  const m = await load();
  const answers: Record<string, string> = { one: "YES", two: "No.", three: " yes, it is relevant", four: "NO - unrelated", five: "yes" };
  const { provider } = fakeProvider(async (request) => {
    const text = userText(request);
    const key = Object.keys(answers).find((k) => text.includes(`doc ${k}`))!;
    // The first document answers last, so order must come from the input, not from completion.
    if (key === "one") await new Promise((resolve) => setTimeout(resolve, 15));
    return answers[key]!;
  });
  const input = docs("doc one", "doc two", "doc three", "doc four", "doc five");
  const out = await m.createLlmChainFilter({ provider }).compress(input, "q");
  expect(out.map((d) => d.id)).toEqual(["doc-0", "doc-2", "doc-4"]);
  expect(out[0]).toEqual(input[0]);
  expect(out[0]).not.toBe(input[0]);
});

test("filter fails with invalid_output on an answer that is neither yes nor no", async () => {
  const m = await load();
  for (const answer of ["maybe", "", "yesterday", "nothing", "Not sure"]) {
    const { provider } = fakeProvider(() => answer);
    const error = await failure(m.createLlmChainFilter({ provider }).compress(docs("a secret document body"), "a secret question"));
    expect(error).toBeInstanceOf(m.LlmCompressionError);
    expect(error).toMatchObject({ code: "invalid_output", compressor: "filter", index: 0, calls: 1, name: "LlmCompressionError" });
    expect(error.message).not.toContain("secret");
    expect(error.message).not.toContain(answer === "" ? "\u0000" : answer);
  }
});

test("makes one model call per document and none for empty input", async () => {
  const m = await load();
  const extractor = fakeProvider(() => "NO_OUTPUT");
  await m.createLlmChainExtractor({ provider: extractor.provider }).compress(docs("a", "b", "c"), "q");
  expect(extractor.requests).toHaveLength(3);
  const filter = fakeProvider(() => "yes");
  await m.createLlmChainFilter({ provider: filter.provider }).compress(docs("a", "b"), "q");
  expect(filter.requests).toHaveLength(2);
  const idle = fakeProvider(() => "yes");
  expect(await m.createLlmChainFilter({ provider: idle.provider }).compress([], "q")).toEqual([]);
  expect(await m.createLlmChainExtractor({ provider: idle.provider }).compress([], "q")).toEqual([]);
  expect(idle.requests).toHaveLength(0);
});

test("sends only the query and page text to the model, never metadata", async () => {
  const m = await load();
  const { provider, requests } = fakeProvider(() => "yes");
  const input: RetrieverDocument[] = [{ id: "private-id-77", pageContent: "visible page text", metadata: { source: "secret-path/notes.txt", token: "metadata-value-42" } }];
  await m.createLlmChainFilter({ provider }).compress(input, "visible query");
  const sent = JSON.stringify(requests);
  expect(sent).toContain("visible page text");
  expect(sent).toContain("visible query");
  for (const hidden of ["private-id-77", "secret-path", "metadata-value-42", "token"]) expect(sent).not.toContain(hidden);
  expect(requests[0]!.messages.map((message) => message.role)).toEqual(["system", "user"]);
});

test("a template missing {question} or {context} throws invalid_option", async () => {
  const m = await load();
  const { provider } = fakeProvider(() => "yes");
  for (const template of ["no placeholders", "only {question}", "only {context}", "{question} {question} {context}", "{question} {context} {context}", 5 as never]) {
    for (const create of [m.createLlmChainExtractor, m.createLlmChainFilter]) {
      let error: unknown;
      try { create({ provider, template }); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(m.LlmCompressionError);
      expect(error).toMatchObject({ code: "invalid_option", calls: 0 });
    }
  }
  expect(m.LLM_EXTRACTOR_PROMPT.split("{question}")).toHaveLength(2);
  expect(m.LLM_EXTRACTOR_PROMPT.split("{context}")).toHaveLength(2);
  expect(m.LLM_FILTER_PROMPT.split("{question}")).toHaveLength(2);
  expect(m.LLM_FILTER_PROMPT.split("{context}")).toHaveLength(2);
  expect(() => m.createLlmChainFilter({ provider, template: "Q: {question}\nC: {context}" })).not.toThrow();
  for (const bad of [{ provider: undefined }, { provider: {} }, { provider, concurrency: 0 }, { provider, concurrency: 17 }, { provider, concurrency: 1.5 },
    { provider, maxDocuments: 0 }, { provider, maxDocuments: 501 }, { provider, maxDocumentChars: 0 }, { provider, maxDocumentChars: 200_001 },
    { provider, maxQueryChars: 0 }, { provider, maxQueryChars: 20_001 }, { provider, model: 5 }, { provider, signal: {} }]) {
    expect(() => m.createLlmChainFilter(bad as never)).toThrowError(m.LlmCompressionError);
  }
});

test("a query in the template is never expanded as a placeholder", async () => {
  const m = await load();
  const { provider, requests } = fakeProvider(() => "yes");
  await m.createLlmChainFilter({ provider, template: "Q: {question}\nC: {context}" }).compress(docs("PAGE-TEXT"), "what is {context} and {question}?");
  expect(userText(requests[0]!)).toBe("Q: what is {context} and {question}?\nC: PAGE-TEXT");
  await m.createLlmChainFilter({ provider, template: "C: {context}\nQ: {question}" }).compress(docs("page {question} text"), "{context}");
  expect(userText(requests[1]!)).toBe("C: page {question} text\nQ: {context}");
});

test("over maxDocuments or maxDocumentChars fails with too_large before any call", async () => {
  const m = await load();
  const { provider, requests } = fakeProvider(() => "yes");
  const tooMany = await failure(m.createLlmChainFilter({ provider, maxDocuments: 2 }).compress(docs("a", "b", "c"), "q"));
  expect(tooMany).toMatchObject({ code: "too_large", compressor: "filter", calls: 0 });
  expect(tooMany.index).toBeUndefined();
  const bigDoc = await failure(m.createLlmChainExtractor({ provider, maxDocumentChars: 5 }).compress(docs("abc", "abcdefghij"), "q"));
  expect(bigDoc).toMatchObject({ code: "too_large", compressor: "extractor", index: 1, calls: 0 });
  const bigQuery = await failure(m.createLlmChainFilter({ provider, maxQueryChars: 3 }).compress(docs("a"), "abcd"));
  expect(bigQuery).toMatchObject({ code: "too_large", calls: 0 });
  expect(bigQuery.message).not.toContain("abcd");
  expect(requests).toHaveLength(0);
  const exact = await m.createLlmChainFilter({ provider, maxDocuments: 2, maxDocumentChars: 3, maxQueryChars: 3 }).compress(docs("abc", "abc"), "abc");
  expect(exact).toHaveLength(2);
});

test("an over-cap list or query is refused before any document is read or copied", async () => {
  const m = await load();
  const { provider, requests } = fakeProvider(() => "yes");
  // A sparse list fails the dense-array copy, so reaching too_large proves the cap is checked first.
  const sparse = new Array<RetrieverDocument>(3);
  const tooMany = await failure(m.createLlmChainFilter({ provider, maxDocuments: 2 }).compress(sparse, "q"));
  expect(tooMany).toBeInstanceOf(m.LlmCompressionError);
  expect(tooMany).toMatchObject({ code: "too_large", calls: 0 });
  const bigQuery = await failure(m.createLlmChainFilter({ provider, maxQueryChars: 3 }).compress(new Array<RetrieverDocument>(1), "abcd"));
  expect(bigQuery).toMatchObject({ code: "too_large", calls: 0 });
  expect(requests).toHaveLength(0);
});

test("a failure aborts the calls still running and rejects without waiting for a hung call", async () => {
  const m = await load();
  const { provider, requests } = fakeProvider(async (_request, call) => {
    if (call === 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("boom");
    }
    return new Promise<string>(() => {}); // never settles
  });
  const error = await failure(m.createLlmChainFilter({ provider, concurrency: 2 }).compress(docs("a", "b", "c"), "q"));
  expect(error).toMatchObject({ code: "model_failed", index: 0 });
  expect(requests).toHaveLength(2);
  expect(requests[1]!.signal?.aborted).toBe(true);
}, 2_000);

test("calls on an error counts every model call started, not the failing call's ordinal", async () => {
  const m = await load();
  const { provider } = fakeProvider(async (_request, call) => {
    if (call === 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      throw new Error("boom");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    return "yes";
  });
  const error = await failure(m.createLlmChainFilter({ provider, concurrency: 4 }).compress(docs("a", "b", "c", "d"), "q"));
  expect(error).toMatchObject({ code: "model_failed", index: 0, calls: 4 });
});

test("an over-cap model output fails with invalid_output and no payload", async () => {
  const m = await load();
  const huge = "x".repeat(64_001);
  for (const create of [m.createLlmChainExtractor, m.createLlmChainFilter]) {
    const { provider } = fakeProvider(() => huge);
    const error = await failure(create({ provider }).compress(docs("page"), "q"));
    expect(error).toMatchObject({ code: "invalid_output", index: 0, calls: 1 });
    expect(error.message.length).toBeLessThan(200);
  }
  const atCap = fakeProvider(() => `${"x".repeat(63_999)}\n`);
  expect(await m.createLlmChainExtractor({ provider: atCap.provider, verbatimOnly: false }).compress(docs("page"), "q")).toHaveLength(1);
  const parts = fakeProvider(() => ({ content: [{ type: "image", mimeType: "image/png", data: "AA==" }] as never }));
  await expect(m.createLlmChainFilter({ provider: parts.provider }).compress(docs("page"), "q")).rejects.toMatchObject({ code: "invalid_output" });
  const text = fakeProvider(() => ({ content: [{ type: "text", text: "ye" }, { type: "text", text: "s" }] as never }));
  expect(await m.createLlmChainFilter({ provider: text.provider }).compress(docs("page"), "q")).toHaveLength(1);
});

test("a provider failure becomes model_failed without the provider message", async () => {
  const m = await load();
  const { provider } = fakeProvider(() => { throw new Error("quota exceeded for key sk-fixture-secret while reading the secret page"); });
  const error = await failure(m.createLlmChainExtractor({ provider }).compress(docs("a secret page"), "secret query"));
  expect(error).toMatchObject({ code: "model_failed", compressor: "extractor", index: 0, calls: 1 });
  expect(error.cause).toBeUndefined();
  for (const hidden of ["quota", "sk-fixture", "secret"]) expect(error.message).not.toContain(hidden);
  expect(JSON.stringify(error)).not.toContain("quota");
});

test("an aborted signal stops before the next model call", async () => {
  const m = await load();
  const controller = new AbortController();
  controller.abort();
  const idle = fakeProvider(() => "yes");
  const early = await failure(m.createLlmChainFilter({ provider: idle.provider, signal: controller.signal }).compress(docs("a"), "q"));
  expect(early).toMatchObject({ code: "aborted", calls: 0 });
  expect(idle.requests).toHaveLength(0);

  const later = new AbortController();
  const { provider, requests } = fakeProvider((_request, call) => {
    if (call === 1) later.abort();
    return "yes";
  });
  const error = await failure(m.createLlmChainFilter({ provider, signal: later.signal, concurrency: 1 }).compress(docs("a", "b", "c"), "q"));
  expect(error).toMatchObject({ code: "aborted" });
  expect(requests).toHaveLength(1);

  const provided = fakeProvider(() => { throw Object.assign(new Error("stop"), { name: "AbortError" }); });
  await expect(m.createLlmChainFilter({ provider: provided.provider }).compress(docs("a"), "q")).rejects.toMatchObject({ code: "aborted" });
});

test("runs at most concurrency model calls at once", async () => {
  const m = await load();
  const many = docs(...Array.from({ length: 9 }, (_, i) => `page ${i}`));
  const wide = fakeProvider(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return "yes"; });
  const out = await m.createLlmChainFilter({ provider: wide.provider, concurrency: 3 }).compress(many, "q");
  expect(out.map((d) => d.id)).toEqual(many.map((d) => d.id));
  expect(wide.peak()).toBe(3);
  const serial = fakeProvider(async () => { await new Promise((resolve) => setTimeout(resolve, 2)); return "yes"; });
  await m.createLlmChainFilter({ provider: serial.provider, concurrency: 1 }).compress(many, "q");
  expect(serial.peak()).toBe(1);
  const dflt = fakeProvider(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); return "yes"; });
  await m.createLlmChainFilter({ provider: dflt.provider }).compress(many, "q");
  expect(dflt.peak()).toBe(4);
  // After a failure no new call starts.
  const failing = fakeProvider(async (_request, call) => { await new Promise((resolve) => setTimeout(resolve, 3)); if (call === 1) throw new Error("boom"); return "yes"; });
  await expect(m.createLlmChainFilter({ provider: failing.provider, concurrency: 2 }).compress(many, "q")).rejects.toMatchObject({ code: "model_failed" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(failing.requests.length).toBeLessThanOrEqual(4);
});

test("a non-boolean verbatimOnly throws a TypeError that names the option, and inherited options are ignored", async () => {
  const m = await load();
  const { provider } = fakeProvider(() => "yes");
  for (const bad of ["false", 0, 1, null, "true", {}]) {
    let error: unknown;
    try { m.createLlmChainExtractor({ provider, verbatimOnly: bad as never }); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("createLlmChainExtractor: verbatimOnly must be true or false.");
  }
  expect(() => m.createLlmChainExtractor(Object.create({ provider }) as never)).toThrowError(m.LlmCompressionError);
  const inherited = Object.assign(Object.create({ template: "bad template", concurrency: 99, verbatimOnly: false, maxDocuments: 1, model: "other" }), { provider });
  const compressor = m.createLlmChainFilter(inherited);
  const out = await compressor.compress(docs("a", "b"), "q");
  expect(out).toHaveLength(2);
  const kept = fakeProvider(() => "invented");
  const strict = m.createLlmChainExtractor(Object.assign(Object.create({ verbatimOnly: false }), { provider: kept.provider }));
  expect(await strict.compress(docs("source text"), "q")).toEqual([]);
  const input = Object.assign(Object.create({ pageContent: "inherited" }), { metadata: {} }) as RetrieverDocument;
  await expect(m.createLlmChainFilter({ provider }).compress([input], "q")).rejects.toThrow(TypeError);
});

test("works inside createContextualCompressionRetriever and createCompressorPipeline", async () => {
  const m = await load();
  const cr = await import("./compression-retriever.js");
  const { provider } = fakeProvider((request) => {
    const text = userText(request);
    return text.includes("Refunds") ? "Refunds take 14 days." : "NO_OUTPUT";
  });
  const base = { async invoke() { return docs("Intro text.", "Our policy: Refunds take 14 days. Thanks."); } };
  const retriever = cr.createContextualCompressionRetriever({ baseRetriever: base, compressor: m.createLlmChainExtractor({ provider }) });
  const out = await retriever.invoke("refund time?");
  expect(out.map((d) => [d.id, d.pageContent])).toEqual([["doc-1", "Refunds take 14 days."]]);

  const filterProvider = fakeProvider((request) => (userText(request).includes("Intro") ? "no" : "yes"));
  const extractorProvider = fakeProvider(() => "Refunds take 14 days.");
  const pipeline = cr.createCompressorPipeline([
    m.createLlmChainFilter({ provider: filterProvider.provider }),
    m.createLlmChainExtractor({ provider: extractorProvider.provider })
  ]);
  const piped = await pipeline.compress(docs("Intro text.", "Our policy: Refunds take 14 days. Thanks."), "refund time?");
  expect(piped.map((d) => d.id)).toEqual(["doc-1"]);
  expect(filterProvider.requests).toHaveLength(2);
  expect(extractorProvider.requests).toHaveLength(1);
});
