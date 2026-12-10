import { expect, it } from "vitest";
import { InMemoryVectorStore, type Doc } from "./vector-store.js";

// Keep the tests collectable before the implementation exists, so RED reports each contract by name.
type Api = typeof import("./sentence-window.js");
const path = "./sentence-window.js";
const load = () => import(path) as Promise<Api>;
const doc = (pageContent: string, metadata: Record<string, unknown> = {}, id?: string): Doc => ({ ...(id === undefined ? {} : { id }), pageContent, metadata });
const TEXT = "Alpha opens the report. Beta follows it. Gamma is the hit. Delta comes next. Omega closes it.";

it("splits a document into one doc per sentence with the surrounding window in metadata", async () => {
  const { splitSentenceWindows } = await load();
  const out = splitSentenceWindows([doc(TEXT, { source: "report" }, "d1")], { windowSize: 1 });
  expect(out.map((d) => d.pageContent)).toEqual([
    "Alpha opens the report.", "Beta follows it.", "Gamma is the hit.", "Delta comes next.", "Omega closes it."
  ]);
  expect(out[2]!.metadata).toMatchObject({
    source: "report",
    window: "Beta follows it. Gamma is the hit. Delta comes next.",
    originalText: "Gamma is the hit.",
    sentenceIndex: 2,
    sourceId: "d1"
  });
});

it("clips the window at the start and end of a document", async () => {
  const { splitSentenceWindows } = await load();
  const out = splitSentenceWindows([doc(TEXT)], { windowSize: 2 });
  expect(out[0]!.metadata.window).toBe("Alpha opens the report. Beta follows it. Gamma is the hit.");
  expect(out[4]!.metadata.window).toBe("Gamma is the hit. Delta comes next. Omega closes it.");
  const zero = splitSentenceWindows([doc(TEXT)], { windowSize: 0 });
  expect(zero[1]!.metadata.window).toBe("Beta follows it.");
});

it("does not split on common abbreviations and decimal numbers", async () => {
  const { splitSentenceWindows } = await load();
  const out = splitSentenceWindows([doc("Dr. Smith paid $3.50 for it, e.g. a pen. J. Doe agreed! Is it 9 a.m. now? Yes.")], { windowSize: 0 });
  expect(out.map((d) => d.pageContent)).toEqual([
    "Dr. Smith paid $3.50 for it, e.g. a pen.", "J. Doe agreed!", "Is it 9 a.m. now?", "Yes."
  ]);
});

it("gives the same ids for the same input", async () => {
  const { splitSentenceWindows } = await load();
  const first = splitSentenceWindows([doc(TEXT, {}, "d1"), doc("One. Two.")], { windowSize: 1 });
  const second = splitSentenceWindows([doc(TEXT, {}, "d1"), doc("One. Two.")], { windowSize: 1 });
  expect(first.map((d) => d.id)).toEqual(second.map((d) => d.id));
  expect(new Set(first.map((d) => d.id)).size).toBe(first.length);
  expect(first[0]!.id).toBe("d1#0");
  expect(first[5]!.id).toMatch(/^doc-[0-9a-f]{16}#0$/);
});

it("hard-splits a sentence longer than maxSentenceChars", async () => {
  const { splitSentenceWindows } = await load();
  const out = splitSentenceWindows([doc(`${"word ".repeat(10).trim()}.`)], { windowSize: 0, maxSentenceChars: 20 });
  expect(out.length).toBeGreaterThan(2);
  for (const piece of out) expect(piece.pageContent.length).toBeLessThanOrEqual(20);
  expect(out.map((d) => d.pageContent).join("").replaceAll(" ", "")).toBe(`${"word".repeat(10)}.`);
});

it("replaceWithWindow swaps the sentence for its window and keeps score and metadata", async () => {
  const { replaceWithWindow } = await load();
  const out = replaceWithWindow([{ id: "s", pageContent: "Gamma.", score: 0.9, metadata: { window: "Beta. Gamma. Delta.", keep: 1 } }] as unknown as Doc[]);
  expect(out).toEqual([{ id: "s", pageContent: "Beta. Gamma. Delta.", score: 0.9, metadata: { window: "Beta. Gamma. Delta.", keep: 1 } }]);
  const custom = replaceWithWindow([doc("x", { around: "x and y" })], { windowMetadataKey: "around" });
  expect(custom[0]!.pageContent).toBe("x and y");
});

it("replaceWithWindow leaves a doc unchanged when the window key is missing", async () => {
  const { replaceWithWindow } = await load();
  const input = [doc("plain", {}), doc("numeric", { window: 3 })];
  expect(replaceWithWindow(input)).toEqual(input);
});

it("replaceWithWindow collapses results with identical windows keeping the best score", async () => {
  const { replaceWithWindow } = await load();
  const shared = { window: "A. B. C." };
  const out = replaceWithWindow([
    { pageContent: "A.", score: 0.4, metadata: { ...shared } },
    { pageContent: "other", metadata: {} },
    { pageContent: "B.", score: 0.8, metadata: { ...shared } },
    { pageContent: "C.", score: 0.6, metadata: { ...shared } }
  ] as unknown as Doc[]);
  expect(out).toHaveLength(2);
  expect(out[0]).toMatchObject({ pageContent: "A. B. C.", score: 0.8 });
  expect(out[1]!.pageContent).toBe("other");
});

it("the retriever embeds sentences and returns windows", async () => {
  const { createSentenceWindowRetriever } = await load();
  const embedded: string[] = [];
  const vectorStore = new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch: async (texts: readonly string[]) => {
    embedded.push(...texts);
    return texts.map((t) => t.includes("hit") ? [1, 0] : [0, 1]);
  } } });
  const retriever = createSentenceWindowRetriever({ vectorStore, windowSize: 1, k: 1 });
  expect(await retriever.addDocuments([doc(TEXT, {}, "d1")])).toEqual(["d1"]);
  expect(embedded).toContain("Gamma is the hit.");
  const found = await retriever.invoke("hit");
  expect(found).toHaveLength(1);
  expect(found[0]!.pageContent).toBe("Beta follows it. Gamma is the hit. Delta comes next.");
  await retriever.deleteDocuments(["d1"]);
  expect(await retriever.invoke("hit")).toEqual([]);
});

it("refuses a windowSize outside zero to ten", async () => {
  const { splitSentenceWindows, createSentenceWindowRetriever, SentenceWindowError } = await load();
  const vectorStore = new InMemoryVectorStore({ embedder: { dimensions: 1, embedBatch: async (t: readonly string[]) => t.map(() => [1]) } });
  for (const windowSize of [-1, 11, 1.5, Number.NaN, "3" as unknown as number]) {
    expect(() => splitSentenceWindows([doc("A. B.")], { windowSize })).toThrow(SentenceWindowError);
    expect(() => createSentenceWindowRetriever({ vectorStore, windowSize })).toThrow(SentenceWindowError);
  }
  try { splitSentenceWindows([doc("A. B.")], { windowSize: 11 }); } catch (error) {
    expect((error as { code: string }).code).toBe("invalid_options");
  }
  try { splitSentenceWindows([{ metadata: {} } as unknown as Doc]); } catch (error) {
    expect((error as { code: string }).code).toBe("invalid_input");
  }
});

it("ignores options inherited from an Object.create base", async () => {
  const { splitSentenceWindows } = await load();
  const options = Object.create({ windowSize: 99, windowMetadataKey: "inherited", maxSentenceChars: 1 }) as Record<string, unknown>;
  const out = splitSentenceWindows([doc(TEXT)], options);
  expect(out[2]!.metadata).toHaveProperty("window");
  expect(out[2]!.metadata).not.toHaveProperty("inherited");
  expect(out[2]!.metadata.window).toBe("Alpha opens the report. Beta follows it. Gamma is the hit. Delta comes next. Omega closes it.");
  const base = Object.create({ pageContent: "inherited text", metadata: {} }) as Doc;
  expect(() => splitSentenceWindows([base])).toThrow();
});

it("refuses a batch where two docs share a source id and indexes nothing", async () => {
  const { createSentenceWindowRetriever, splitSentenceWindows } = await load();
  const vectorStore = new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch: async (texts: readonly string[]) => texts.map(() => [1, 0]) } });
  const retriever = createSentenceWindowRetriever({ vectorStore, windowSize: 0, k: 10 });
  const clash = [doc("One. Two.", {}, "x"), doc("Three. Four.", {}, "x")];
  await expect(retriever.addDocuments(clash)).rejects.toMatchObject({ name: "SentenceWindowError", code: "invalid_input" });
  expect(() => splitSentenceWindows(clash)).toThrowError(expect.objectContaining({ code: "invalid_input" }));
  expect(await retriever.invoke("q")).toEqual([]);
});

it("refuses two id-less docs with identical text in one batch", async () => {
  const { splitSentenceWindows } = await load();
  expect(() => splitSentenceWindows([doc("Same text. Again."), doc("Same text. Again.")])).toThrowError(expect.objectContaining({ code: "invalid_input" }));
});

it("still replaces a source id that is added again in a later batch", async () => {
  const { createSentenceWindowRetriever } = await load();
  const vectorStore = new InMemoryVectorStore({ embedder: { dimensions: 2, embedBatch: async (texts: readonly string[]) => texts.map(() => [1, 0]) } });
  const retriever = createSentenceWindowRetriever({ vectorStore, windowSize: 0, k: 10 });
  await retriever.addDocuments([doc("One. Two.", {}, "x")]);
  await retriever.addDocuments([doc("Three.", {}, "x")]);
  expect((await retriever.invoke("q")).map((d) => d.pageContent)).toEqual(["Three."]);
});

it("refuses metadata that cannot be cloned without echoing it", async () => {
  const { splitSentenceWindows } = await load();
  for (const bad of [() => 1, Symbol("secretvalue")]) {
    let caught: unknown;
    try { splitSentenceWindows([doc("One. Two.", { bad })]); } catch (error) { caught = error; }
    expect(caught).toMatchObject({ name: "SentenceWindowError", code: "invalid_input", message: "metadata must be cloneable." });
    expect((caught as Error).cause).toBeUndefined();
    expect(String((caught as Error).stack)).not.toContain("secretvalue");
  }
});

it("refuses the same metadata key for the window and the sentence", async () => {
  const { splitSentenceWindows } = await load();
  expect(() => splitSentenceWindows([doc("One.")], { windowMetadataKey: "k", originalTextMetadataKey: "k" })).toThrowError(expect.objectContaining({ code: "invalid_options" }));
});

it("overwrites sentenceIndex and sourceId from the source metadata", async () => {
  const { splitSentenceWindows } = await load();
  const out = splitSentenceWindows([doc("One. Two.", { sentenceIndex: 99, sourceId: "other" }, "d")]);
  expect(out.map((d) => [d.metadata.sentenceIndex, d.metadata.sourceId])).toEqual([[0, "d"], [1, "d"]]);
});

it("trims trailing white space from each sentence", async () => {
  const { splitSentenceWindows } = await load();
  const out = splitSentenceWindows([doc("foo  \n\nbar")], { windowSize: 0 });
  expect(out.map((d) => d.pageContent)).toEqual(["foo", "bar"]);
});
