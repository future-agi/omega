import { beforeAll, describe, expect, it, vi } from "vitest";
import { chatPromptTemplate, messagesPlaceholder, promptTemplate } from "./prompt-templates.js";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";
import type { Message } from "./types.js";

// A missing implementation fails named contracts rather than preventing RED collection.
let loaded: typeof import("./few-shot-prompts.js") | undefined;
let loadError: unknown;
beforeAll(async () => {
  const modulePath = "./few-shot-prompts.ts";
  try { loaded = await import(modulePath) as typeof import("./few-shot-prompts.js"); }
  catch (error) { loadError = error; }
});
function api(): typeof import("./few-shot-prompts.js") {
  if (!loaded) throw new Error("Missing few-shot prompts API", { cause: loadError });
  return loaded;
}

type Example = Record<string, string>;
const examplePrompt = promptTemplate("{question}: {answer}");
const examples = [{ question: "one", answer: "1" }, { question: "two", answer: "2" }];
class FakeEmbedder implements Pick<BatchMemoryEmbedder, "embedBatch"> {
  calls: { texts: string[]; kind: string | undefined }[] = [];
  constructor(readonly vectors: Record<string, number[]> = {}) {}
  async embedBatch(texts: readonly string[], kind?: "document" | "query"): Promise<number[][]> {
    this.calls.push({ texts: [...texts], kind });
    return texts.map((text) => [...(Object.hasOwn(this.vectors, text) ? this.vectors[text]! : [1, 0])]);
  }
}

describe("fewShotPromptTemplate", () => {
  it("formats prefix suffix and separators without reinterpreting example braces", async () => {
    const { fewShotPromptTemplate } = api();
    const prompt = fewShotPromptTemplate({ examples, examplePrompt, prefix: "Solve {topic}", suffix: "{question} ({topic})" });
    expect(prompt.inputVariables).toEqual(["topic", "question"]);
    expect(Object.isFrozen(prompt.inputVariables)).toBe(true);
    expect(await prompt.format({ topic: "math", question: "three" })).toBe("Solve math\n\none: 1\n\ntwo: 2\n\nthree (math)");
    expect(await fewShotPromptTemplate({ examples: [{ question: "{literal}", answer: "{{x}}" }], examplePrompt, prefix: "{{rules}}", suffix: "end", exampleSeparator: "|" }).format({})).toBe("{rules}|{literal}: {{x}}|end");
    expect(await fewShotPromptTemplate({ examples: [], examplePrompt, suffix: "" }).format({})).toBe("");
  });

  it("snapshots examples and ignores inherited example values", async () => {
    const { fewShotPromptTemplate } = api();
    const source = [{ question: "before", answer: "1" }];
    const prompt = fewShotPromptTemplate({ examples: source, examplePrompt, suffix: "end" });
    source[0]!.question = "after";
    source.push({ question: "new", answer: "2" });
    expect(await prompt.format({})).toBe("before: 1\n\nend");
    const inherited = Object.assign(Object.create({ answer: "inherited" }) as Example, { question: "own" });
    await expect(fewShotPromptTemplate({ examples: [inherited], examplePrompt, suffix: "" }).format({})).rejects.toThrow(/answer/);
  });

  it("uses asynchronous class selectors with copied inputs and outputs", async () => {
    const { fewShotPromptTemplate } = api();
    class Selector {
      selected = [{ question: "chosen", answer: "yes" }];
      addExample(example: Example): void { this.selected.push(example); }
      async selectExamples(input: Example): Promise<Example[]> {
        expect(input.question).toBe("next");
        input.question = "mutated";
        return this.selected;
      }
    }
    const selector = new Selector();
    const values = { question: "next" };
    const prompt = fewShotPromptTemplate({ exampleSelector: selector, examplePrompt, suffix: "{question}" });
    expect(await prompt.format(values)).toBe("chosen: yes\n\nnext");
    expect(values.question).toBe("next");
  });

  it("preserves template class receivers", async () => {
    const { fewShotPromptTemplate } = api();
    class Template {
      inputVariables = ["question"];
      prefix = "Q=";
      format(values: Readonly<Record<string, unknown>>): string { return this.prefix + String(values.question); }
      partial(): this { return this; }
    }
    expect(await fewShotPromptTemplate({ examples, examplePrompt: new Template(), suffix: "" }).format({})).toBe("Q=one\n\nQ=two");
  });

  it("rejects missing or competing sources and malformed configurations", () => {
    const { fewShotPromptTemplate } = api();
    type Options = Parameters<typeof fewShotPromptTemplate>[0];
    const selector = { addExample() {}, async selectExamples() { return []; } };
    for (const config of [
      { examplePrompt, suffix: "" },
      { examples: [], exampleSelector: selector, examplePrompt, suffix: "" },
      { examples: [], examplePrompt, suffix: "{broken" },
      { examples: [], examplePrompt, suffix: 1 },
      { examples: [], examplePrompt, suffix: "", exampleSeparator: null },
      { examples: [{ answer: 1 }], examplePrompt, suffix: "" },
      { examples: new Array(1), examplePrompt, suffix: "" },
      { examples: [], examplePrompt: {}, suffix: "" },
      { exampleSelector: {}, examplePrompt, suffix: "" }
    ]) expect(() => fewShotPromptTemplate(config as unknown as Options)).toThrow();
  });

  it("rejects accessors without invocation and does not use Object.prototype options or methods", async () => {
    const { fewShotPromptTemplate } = api();
    let reads = 0;
    const getter = { get question() { reads++; return "bad"; }, answer: "1" };
    expect(() => fewShotPromptTemplate({ examples: [getter], examplePrompt, suffix: "" })).toThrow();
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "selectExamples");
    try {
      Object.defineProperty(Object.prototype, "selectExamples", { configurable: true, value: async () => examples });
      expect(() => fewShotPromptTemplate({ exampleSelector: { addExample() {} } as unknown as import("./few-shot-prompts.js").ExampleSelector, examplePrompt, suffix: "" })).toThrow();
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "selectExamples", previous);
      else Reflect.deleteProperty(Object.prototype, "selectExamples");
    }
    const options = Object.assign(Object.create({ examples }) as object, { examplePrompt, suffix: "" });
    expect(() => fewShotPromptTemplate(options as Parameters<typeof fewShotPromptTemplate>[0])).toThrow();
    expect(reads).toBe(0);
  });

  it("propagates selector failures and validates selected examples", async () => {
    const { fewShotPromptTemplate } = api();
    const selector = { addExample() {}, async selectExamples(): Promise<Example[]> { throw new Error("selection failed"); } };
    await expect(fewShotPromptTemplate({ exampleSelector: selector, examplePrompt, suffix: "" }).format({})).rejects.toThrow("selection failed");
    selector.selectExamples = async () => [{ question: 3 }] as unknown as Example[];
    await expect(fewShotPromptTemplate({ exampleSelector: selector, examplePrompt, suffix: "" }).format({})).rejects.toThrow();
  });
});

describe("fewShotChatMessages", () => {
  it("splices selected examples through messagesPlaceholder in role order", async () => {
    const { fewShotChatMessages } = api();
    const fewShot = fewShotChatMessages({ examples, exampleMessages: chatPromptTemplate([["user", "{question}"], ["assistant", "{answer}"]]) });
    const prompt = chatPromptTemplate([["system", "Rules"], messagesPlaceholder("examples"), ["user", "{question}"]]);
    expect(prompt.formatMessages({ examples: await fewShot.formatMessages({}), question: "next" })).toEqual([
      { role: "system", content: "Rules" }, { role: "user", content: "one" }, { role: "assistant", content: "1" },
      { role: "user", content: "two" }, { role: "assistant", content: "2" }, { role: "user", content: "next" }
    ]);
  });

  it("supports dynamic selection and copies custom template message payloads", async () => {
    const { fewShotChatMessages } = api();
    const messages: Message[] = [{ role: "assistant", content: "answer", metadata: { nested: [1] } }];
    class Template {
      inputVariables = [];
      formatMessages(): Message[] { return messages; }
    }
    const selectExamples = vi.fn(async () => examples.slice(0, 1));
    const prompt = fewShotChatMessages({ exampleSelector: { selectExamples, addExample() {} }, exampleMessages: new Template() });
    const first = await prompt.formatMessages({ question: "q" });
    first[0]!.metadata!.nested = [2];
    expect(messages[0]!.metadata!.nested).toEqual([1]);
    expect((await prompt.formatMessages({}))[0]!.metadata!.nested).toEqual([1]);
    expect(selectExamples).toHaveBeenCalledWith({ question: "q" });
  });
});

describe("createLengthBasedExampleSelector", () => {
  it("subtracts input word length and includes exact-boundary examples in insertion order", async () => {
    const { createLengthBasedExampleSelector } = api();
    const selector = createLengthBasedExampleSelector({ examples, examplePrompt, maxLength: 5 });
    expect(await selector.selectExamples({ query: "next" })).toEqual(examples);
    expect(await selector.selectExamples({ query: "two words" })).toEqual(examples.slice(0, 1));
    expect(await selector.selectExamples({ query: "one two three four five six" })).toEqual([]);
    expect(await selector.selectExamples({ query: "  \n " })).toEqual(examples);
  });

  it("includes fractional exact fits without admitting genuinely over-budget examples", async () => {
    const { createLengthBasedExampleSelector } = api();
    const select = (texts: string[], maxLength: number) => createLengthBasedExampleSelector({
      examples: texts.map((text) => ({ text })), examplePrompt: promptTemplate("{text}"),
      maxLength, getTextLength: (text) => text.length / 10
    }).selectExamples({ text: "hi" });
    expect(await select(["hello"], 0.7)).toEqual([{ text: "hello" }]);
    expect(await select(["a"], 0.3)).toEqual([{ text: "a" }]);
    expect(await select(Array.from({ length: 1000 }, () => "a"), 100.2)).toHaveLength(1000);
    expect(await select(["hello"], 0.699)).toEqual([]);
    expect(await select(["a"], 0.199)).toEqual([]);
    const tiny = createLengthBasedExampleSelector({ examples: [{ text: "a" }],
      examplePrompt: promptTemplate("{text}"), maxLength: 0,
      getTextLength: (text) => text ? Number.MIN_VALUE : 0 });
    expect(await tiny.selectExamples({})).toEqual([]);
  });

  it("stops at the first oversized example rather than skipping ahead", async () => {
    const { createLengthBasedExampleSelector } = api();
    const selector = createLengthBasedExampleSelector({ examples: [{ text: "too many words" }, { text: "small" }], examplePrompt: promptTemplate("{text}"), maxLength: 2 });
    expect(await selector.selectExamples({})).toEqual([]);
  });

  it("uses custom lengths and snapshots additions and selected results", async () => {
    const { createLengthBasedExampleSelector } = api();
    const selector = createLengthBasedExampleSelector({ examples: [], examplePrompt: promptTemplate("{text}"), maxLength: 4, getTextLength: (text) => text.length });
    const example = { text: "abc" };
    await selector.addExample(example);
    example.text = "changed";
    const result = await selector.selectExamples({ text: "x" });
    expect(result).toEqual([{ text: "abc" }]);
    result[0]!.text = "changed";
    expect(await selector.selectExamples({ text: "x" })).toEqual([{ text: "abc" }]);
    expect(await selector.selectExamples({ text: "xx" })).toEqual([]);
  });

  it("validates budgets and custom length results", async () => {
    const { createLengthBasedExampleSelector } = api();
    for (const maxLength of [-1, NaN, Infinity]) expect(() => createLengthBasedExampleSelector({ examples, examplePrompt, maxLength })).toThrow();
    for (const length of [-1, NaN, Infinity]) expect(() => createLengthBasedExampleSelector({ examples, examplePrompt, maxLength: 3, getTextLength: () => length })).toThrow();
    const selector = createLengthBasedExampleSelector({ examples: [], examplePrompt, maxLength: 0, getTextLength: () => NaN });
    await expect(selector.selectExamples({})).rejects.toThrow();
  });
});

describe("createSemanticSimilarityExampleSelector", () => {
  it("ranks cosine similarity with stable insertion ties and default k four", async () => {
    const { createSemanticSimilarityExampleSelector } = api();
    const embedder = new FakeEmbedder({ q: [1, 0], a: [0, 1], b: [1, 0], c: [2, 0], d: [-1, 0], e: [1, 1] });
    const source = ["a", "b", "c", "d", "e"].map((text) => ({ text }));
    const selector = createSemanticSimilarityExampleSelector({ examples: source, embedder });
    expect((await selector.selectExamples({ text: "q" })).map((e) => e.text)).toEqual(["b", "c", "e", "a"]);
    expect((await createSemanticSimilarityExampleSelector({ examples: source, embedder, k: 2 }).selectExamples({ text: "q" })).map((e) => e.text)).toEqual(["b", "c"]);
  });

  it("serializes sorted own values and applies inputKeys to examples and queries only", async () => {
    const { createSemanticSimilarityExampleSelector } = api();
    const embedder = new FakeEmbedder();
    await createSemanticSimilarityExampleSelector({ examples: [{ z: "Z", a: "A" }], embedder }).selectExamples({ z: "last", a: "first" });
    expect(embedder.calls).toEqual([{ texts: ["A Z"], kind: "document" }, { texts: ["first last"], kind: "query" }]);
    const keys = ["question", "missing"];
    const selector = createSemanticSimilarityExampleSelector({ examples: [{ question: "example", answer: "ignored" }], embedder, inputKeys: keys });
    keys.push("answer");
    const input = Object.assign(Object.create({ missing: "inherited" }) as Example, { question: "query" });
    Object.defineProperty(input, "ignored", { enumerable: true, get() { throw new Error("unused"); } });
    await selector.selectExamples(input);
    expect(embedder.calls.slice(2)).toEqual([{ texts: ["example"], kind: "document" }, { texts: ["query"], kind: "query" }]);
  });

  it("embeds examples lazily once across concurrent selections and only additions later", async () => {
    const { createSemanticSimilarityExampleSelector } = api();
    const embedder = new FakeEmbedder();
    const source = [{ text: "a" }];
    const selector = createSemanticSimilarityExampleSelector({ examples: source, embedder });
    source[0]!.text = "mutated";
    expect(embedder.calls).toEqual([]);
    await Promise.all([selector.selectExamples({ text: "q" }), selector.selectExamples({ text: "q2" })]);
    const added = { text: "b" };
    await selector.addExample(added);
    added.text = "mutated";
    const result = await selector.selectExamples({ text: "q3" });
    result[0]!.text = "mutated output";
    expect(await selector.selectExamples({ text: "q4" })).toEqual([{ text: "a" }, { text: "b" }]);
    expect(embedder.calls.filter((c) => c.kind === "document").map((c) => c.texts)).toEqual([["a"], ["b"]]);
  });

  it("keeps in-flight selection snapshots coherent when examples are added", async () => {
    const { createSemanticSimilarityExampleSelector } = api();
    let unblock: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { unblock = resolve; });
    const embedder = { async embedBatch(texts: readonly string[]) { await gate; return texts.map(() => [1, 0]); } };
    const selector = createSemanticSimilarityExampleSelector({ examples: [{ text: "a" }], embedder });
    const pending = selector.selectExamples({});
    await selector.addExample({ text: "b" });
    unblock!();
    expect(await pending).toEqual([{ text: "a" }]);
    expect(await selector.selectExamples({})).toEqual([{ text: "a" }, { text: "b" }]);
  });

  it("uses MMR diversity from the fetched similarity pool", async () => {
    const { createSemanticSimilarityExampleSelector } = api();
    const embedder = new FakeEmbedder({ q: [1, 0], a: [1, 0], duplicate: [1, 0], diverse: [0.6, 0.8] });
    const source = ["a", "duplicate", "diverse"].map((text) => ({ text }));
    const select = async (fetchK: number, lambda: number) => (await createSemanticSimilarityExampleSelector({ examples: source, embedder, k: 2, mmr: { fetchK, lambda } }).selectExamples({ text: "q" })).map((e) => e.text);
    expect(await select(3, 0.2)).toEqual(["a", "diverse"]);
    expect(await select(2, 0.2)).toEqual(["a", "duplicate"]);
    expect(await select(3, 1)).toEqual(["a", "duplicate"]);
  });

  it("handles zero and extreme finite vectors without unstable scores", async () => {
    const { createSemanticSimilarityExampleSelector } = api();
    const embedder = new FakeEmbedder({ q: [1e308, 1e308], zero: [0, 0], same: [1e308, 1e308], tiny: [1e-308, 1e-308], opposite: [-1, -1] });
    const selector = createSemanticSimilarityExampleSelector({ examples: ["zero", "same", "tiny", "opposite"].map((text) => ({ text })), embedder });
    expect((await selector.selectExamples({ text: "q" })).map((e) => e.text)).toEqual(["same", "tiny", "zero", "opposite"]);
    expect((await selector.selectExamples({ text: "zero" })).map((e) => e.text)).toEqual(["zero", "same", "tiny", "opposite"]);
  });

  it("does not call the embedder for empty examples or k zero", async () => {
    const { createSemanticSimilarityExampleSelector } = api();
    const embedder = new FakeEmbedder();
    expect(await createSemanticSimilarityExampleSelector({ examples: [], embedder }).selectExamples({})).toEqual([]);
    expect(await createSemanticSimilarityExampleSelector({ examples, embedder, k: 0 }).selectExamples({})).toEqual([]);
    expect(embedder.calls).toEqual([]);
  });

  it("rejects invalid numeric options and malformed inputKeys", () => {
    const { createSemanticSimilarityExampleSelector } = api();
    const base = { examples, embedder: new FakeEmbedder() };
    for (const k of [-1, 1.5, NaN, Infinity]) expect(() => createSemanticSimilarityExampleSelector({ ...base, k })).toThrow();
    for (const mmr of [{ fetchK: 1 }, { fetchK: 2.5 }, { fetchK: NaN }, { lambda: -0.1 }, { lambda: 1.1 }, { lambda: NaN }]) expect(() => createSemanticSimilarityExampleSelector({ ...base, mmr })).toThrow();
    for (const inputKeys of [[1], new Array(1), ["a", "a"]]) expect(() => createSemanticSimilarityExampleSelector({ ...base, inputKeys: inputKeys as string[] })).toThrow();
  });

  it("rejects malformed vector batches and query dimension mismatches", async () => {
    const { createSemanticSimilarityExampleSelector } = api();
    for (const batch of [[], [[]], [[NaN]], [[Infinity]], [["1"]], new Array(1), [new Array(2)]]) {
      const embedder = { async embedBatch() { return batch as number[][]; } };
      await expect(createSemanticSimilarityExampleSelector({ examples: [{ text: "a" }], embedder }).selectExamples({})).rejects.toThrow();
    }
    const embedder = new FakeEmbedder({ a: [1, 0], q: [1] });
    await expect(createSemanticSimilarityExampleSelector({ examples: [{ text: "a" }], embedder }).selectExamples({ text: "q" })).rejects.toThrow(/dimension/i);
    await expect(createSemanticSimilarityExampleSelector({ examples: [{ text: "a" }, { text: "q" }], embedder }).selectExamples({})).rejects.toThrow(/dimension/i);
  });

  it("retries failed example embedding without caching rejected promises", async () => {
    const { createSemanticSimilarityExampleSelector } = api();
    let attempts = 0;
    const embedder = { async embedBatch(texts: readonly string[], kind?: string) {
      if (kind === "document" && attempts++ === 0) throw new Error("retry me");
      return texts.map(() => [1, 0]);
    } };
    const selector = createSemanticSimilarityExampleSelector({ examples: [{ text: "a" }], embedder });
    await expect(selector.selectExamples({})).rejects.toThrow("retry me");
    expect(await selector.selectExamples({})).toEqual([{ text: "a" }]);
    expect(attempts).toBe(2);
  });

  it("copies prototype-sensitive keys without mutating Object.prototype", async () => {
    const { createSemanticSimilarityExampleSelector } = api();
    const example = { ["__proto__"]: "safe", constructor: "own", text: "x" };
    const selector = createSemanticSimilarityExampleSelector({ examples: [example], embedder: new FakeEmbedder() });
    const result = await selector.selectExamples({});
    expect(result[0]).toEqual(example);
    expect(Object.hasOwn(result[0]!, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(result[0]!)).toBe(null);
    expect(Object.hasOwn(Object.prototype, "text")).toBe(false);
  });
});
