import { describe, expect, it, vi } from "vitest";
import type { BatchMemoryEmbedder } from "./vertex-embedder.js";
import type { TextSplitterDocument } from "./text-splitters.js";

// Deterministic fake-vector fixtures, not live-provider or external LangChain evidence.
type BreakpointType = "percentile" | "standard_deviation" | "interquartile" | "gradient";
interface Options {
  embedder: Pick<BatchMemoryEmbedder, "embedBatch">;
  bufferSize?: number;
  breakpointType?: BreakpointType;
  breakpointAmount?: number;
  numberOfChunks?: number;
  sentenceSplitRegex?: RegExp;
  minChunkSize?: number;
}
interface Chunker {
  splitTextSemantically(text: string, options: Options): Promise<string[]>;
  splitDocumentsSemantically(docs: readonly TextSplitterDocument[], options: Options): Promise<Required<TextSplitterDocument>[]>;
}

// Resolve inside each test so absent implementation fails every named RED test.
async function load(): Promise<Chunker> {
  const path = "./semantic-chunker.js";
  return await import(/* @vite-ignore */ path) as Chunker;
}

function fake(vectors: number[][]) {
  return { embedBatch: vi.fn<BatchMemoryEmbedder["embedBatch"]>().mockResolvedValue(vectors) };
}

// Unit vectors with prescribed consecutive cosine distances (up to roundoff).
function vectorsFor(distances: readonly number[]): number[][] {
  let angle = 0;
  return [[1, 0], ...distances.map((distance) => {
    angle += Math.acos(1 - distance);
    return [Math.cos(angle), Math.sin(angle)];
  })];
}
const topicText = "A. B. C. D.";
const topicVectors = [[1, 0], [1, 0], [0, 1], [0, 1]];

describe("splitTextSemantically", () => {
  it.each([
    ["percentile", 50],
    ["standard_deviation", 1],
    ["interquartile", 0.5]
  ] as const)("splits the planted topic shift using %s", async (breakpointType, breakpointAmount) => {
    const { splitTextSemantically } = await load();
    expect(await splitTextSemantically(topicText, {
      embedder: fake(topicVectors), breakpointType, breakpointAmount
    })).toEqual(["A. B.", "C. D."]);
  });

  it.each([
    ["percentile", 95], ["standard_deviation", 3], ["interquartile", 1.5], ["gradient", 95]
  ] as const)("uses the LangChain default amount for %s", async (breakpointType, breakpointAmount) => {
    const { splitTextSemantically } = await load();
    const distances = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0];
    const text = distances.map((_value, index) => `${index}.`).concat("12.").join(" ");
    const implicit = await splitTextSemantically(text, { embedder: fake(vectorsFor(distances)), breakpointType });
    const explicit = await splitTextSemantically(text, { embedder: fake(vectorsFor(distances)), breakpointType, breakpointAmount });
    expect(implicit).toEqual(explicit);
    expect(implicit).toHaveLength(2);
  });

  it("defaults to percentile 95 with strict greater-than breakpoints", async () => {
    const { splitTextSemantically } = await load();
    expect(await splitTextSemantically(topicText, { embedder: fake(topicVectors) })).toEqual(["A. B.", "C. D."]);
    const ties = fake([[1, 0], [0, 1], [1, 0], [0, 1]]);
    expect(await splitTextSemantically(topicText, { embedder: ties, breakpointAmount: 0 })).toEqual([topicText]);
    expect(await splitTextSemantically(topicText, { embedder: fake(topicVectors), breakpointAmount: 100 })).toEqual([topicText]);
  });

  it("linearly interpolates percentile instead of selecting the nearest rank", async () => {
    const { splitTextSemantically } = await load();
    // Median of [0, .2, .6, 1] is .4: boundaries after C and D.
    expect(await splitTextSemantically("A. B. C. D. E.", {
      embedder: fake(vectorsFor([0, 0.2, 0.6, 1])), breakpointAmount: 50
    })).toEqual(["A. B. C.", "D.", "E."]);
  });

  it("uses population standard deviation rather than sample deviation", async () => {
    const { splitTextSemantically } = await load();
    // [0, 0, 1]: population threshold .946 < 1; sample threshold 1.084 > 1.
    expect(await splitTextSemantically(topicText, {
      embedder: fake([[1, 0], [1, 0], [1, 0], [0, 1]]),
      breakpointType: "standard_deviation", breakpointAmount: 1.3
    })).toEqual(["A. B. C.", "D."]);
  });

  it("uses mean plus amount times IQR, not the upper quartile fence", async () => {
    const { splitTextSemantically } = await load();
    // Mean .475, Q1 .225, Q3 .725. Threshold .725, not .975.
    expect(await splitTextSemantically("A. B. C. D. E.", {
      embedder: fake(vectorsFor([0, 0.3, 0.7, 0.9])),
      breakpointType: "interquartile", breakpointAmount: 0.5
    })).toEqual(["A. B. C. D.", "E."]);
  });

  it("splits on numpy-style gradient values, including one-sided endpoints", async () => {
    const { splitTextSemantically } = await load();
    // Distances [0, .2, 1, .9], gradient [.2, .5, .35, -.1].
    // The 75th-percentile gradient is .3875: split after B, not C or D.
    expect(await splitTextSemantically("A. B. C. D. E.", {
      embedder: fake(vectorsFor([0, 0.2, 1, 0.9])), breakpointType: "gradient", breakpointAmount: 75
    })).toEqual(["A. B.", "C. D. E."]);
    expect(await splitTextSemantically(topicText, {
      embedder: fake(vectorsFor([1, 0, 0.5])), breakpointType: "gradient", breakpointAmount: 75
    })).toEqual(["A. B. C.", "D."]);
  });

  it("interpolates cluster-count percentile and overrides gradient and amount", async () => {
    const { splitTextSemantically } = await load();
    // Four distances, requested 2 -> percentile 100 * (4 - 2) / (4 - 1).
    expect(await splitTextSemantically("A. B. C. D. E.", {
      embedder: fake(vectorsFor([0, 0.2, 1, 0.9])),
      breakpointType: "gradient", breakpointAmount: 0, numberOfChunks: 2
    })).toEqual(["A. B. C.", "D. E."]);
  });

  it("clamps cluster-count interpolation without promising an exact chunk count", async () => {
    const { splitTextSemantically } = await load();
    expect(await splitTextSemantically(topicText, { embedder: fake(topicVectors), numberOfChunks: 1 })).toEqual([topicText]);
    expect(await splitTextSemantically(topicText, { embedder: fake(topicVectors), numberOfChunks: 100 })).toEqual(["A. B.", "C. D."]);
  });

  it.each([0, 1, 2, 20])("embeds one document-kind batch with bufferSize=%s", async (bufferSize) => {
    const { splitTextSemantically } = await load();
    const embedder = fake(topicVectors);
    await splitTextSemantically(topicText, { embedder, bufferSize });
    const sentences = ["A.", "B.", "C.", "D."];
    expect(embedder.embedBatch).toHaveBeenCalledExactlyOnceWith(sentences.map((_text, index) =>
      sentences.slice(Math.max(0, index - bufferSize), index + bufferSize + 1).join(" ")
    ), "document");
  });

  it("defaults to one buffered neighbour and preserves the embedder receiver", async () => {
    const { splitTextSemantically } = await load();
    const embedder = {
      vectors: topicVectors,
      embedBatch: vi.fn(async function (this: { vectors: number[][] }, _texts: readonly string[]) { return this.vectors; })
    };
    expect(await splitTextSemantically(topicText, { embedder })).toEqual(["A. B.", "C. D."]);
    expect(embedder.embedBatch).toHaveBeenCalledExactlyOnceWith(["A. B.", "A. B. C.", "B. C. D.", "C. D."], "document");
  });

  it("ignores inherited call substitution on the embedBatch callback", async () => {
    const { splitTextSemantically } = await load();
    const invoked = vi.fn();
    const embedder = {
      vectors: topicVectors,
      embedBatch: async function (this: { vectors: number[][] }, texts: readonly string[], kind?: Parameters<BatchMemoryEmbedder["embedBatch"]>[1]) {
        invoked(this, texts, kind);
        return this.vectors;
      }
    };
    const substitute = vi.fn(async () => [[1, 0], [1, 0], [1, 0], [1, 0]]);
    Object.setPrototypeOf(embedder.embedBatch, { call: substitute });
    expect(await splitTextSemantically(topicText, { embedder })).toEqual(["A. B.", "C. D."]);
    expect(substitute).not.toHaveBeenCalled();
    expect(invoked).toHaveBeenCalledExactlyOnceWith(embedder, ["A. B.", "A. B. C.", "B. C. D.", "C. D."], "document");
  });

  it("supports a null-prototype embedBatch callable", async () => {
    const { splitTextSemantically } = await load();
    const invoked = vi.fn();
    const embedder = {
      vectors: topicVectors,
      embedBatch: async function (this: { vectors: number[][] }, texts: readonly string[], kind?: Parameters<BatchMemoryEmbedder["embedBatch"]>[1]) {
        invoked(this, texts, kind);
        return this.vectors;
      }
    };
    Object.setPrototypeOf(embedder.embedBatch, null);
    expect(await splitTextSemantically(topicText, { embedder })).toEqual(["A. B.", "C. D."]);
    expect(invoked).toHaveBeenCalledExactlyOnceWith(embedder, ["A. B.", "A. B. C.", "B. C. D.", "C. D."], "document");
  });

  it("lets buffering change topic decisions without putting buffered text in output", async () => {
    const { splitTextSemantically } = await load();
    const embedder = { embedBatch: vi.fn(async (texts: readonly string[]) =>
      texts[0] === "A." ? topicVectors : [[1, 0], [1, 0], [1, 0], [1, 0]]) };
    expect(await splitTextSemantically(topicText, { embedder, bufferSize: 0 })).toEqual(["A. B.", "C. D."]);
    expect(await splitTextSemantically(topicText, { embedder })).toEqual([topicText]);
  });

  it("handles empty and single-sentence input without embedding or trimming", async () => {
    const { splitTextSemantically } = await load();
    const embedder = fake([]);
    expect(await splitTextSemantically("", { embedder })).toEqual([]);
    expect(await splitTextSemantically("  Hello 😀!  ", { embedder })).toEqual(["  Hello 😀!  "]);
    expect(await splitTextSemantically(" \t ", { embedder })).toEqual([" \t "]);
    expect(embedder.embedBatch).not.toHaveBeenCalled();
  });

  it("handles two sentences deterministically, including gradient and cluster count", async () => {
    const { splitTextSemantically } = await load();
    for (const breakpointType of ["percentile", "standard_deviation", "interquartile", "gradient"] as const) {
      const embedder = fake([[1, 0], [0, 1]]);
      expect(await splitTextSemantically("A. B.", { embedder, breakpointType, numberOfChunks: 2 })).toEqual(["A. B."]);
      expect(embedder.embedBatch).toHaveBeenCalledTimes(breakpointType === "gradient" ? 0 : 1);
    }
  });

  it("uses zero-vector distance zero, not one or NaN", async () => {
    const { splitTextSemantically } = await load();
    expect(await splitTextSemantically(topicText, {
      embedder: fake([[0, 0], [1, 0], [0.8, 0.6], [0, 0]]), breakpointAmount: 50
    })).toEqual(["A. B.", "C. D."]);
    expect(await splitTextSemantically(topicText, { embedder: fake(Array.from({ length: 4 }, () => [0, 0])) })).toEqual([topicText]);
  });

  it("normalizes vectors stably at huge and tiny finite magnitudes", async () => {
    const { splitTextSemantically } = await load();
    for (const scale of [1e300, 1e-300]) {
      expect(await splitTextSemantically(topicText, {
        embedder: fake(topicVectors.map((vector) => vector.map((value) => value * scale)))
      })).toEqual(["A. B.", "C. D."]);
    }
  });

  it.each(["null prototype", "inherited map getter"])("normalizes caller vectors without inherited methods: %s", async (shape) => {
    const { splitTextSemantically } = await load();
    const vectors = topicVectors.map((vector) => [...vector]);
    const prototype = shape === "null prototype" ? null : Object.create(Array.prototype);
    if (prototype !== null) Object.defineProperty(prototype, "map", { get() { throw new Error("inherited map invoked"); } });
    Object.setPrototypeOf(vectors[0]!, prototype);
    expect(await splitTextSemantically(topicText, { embedder: fake(vectors) })).toEqual(["A. B.", "C. D."]);
  });

  it("keeps Unicode sentences intact and normalizes sentence delimiters to spaces", async () => {
    const { splitTextSemantically } = await load();
    expect(await splitTextSemantically("猫😀!\n犬?\t星🌠.  月!", { embedder: fake(topicVectors) }))
      .toEqual(["猫😀! 犬?", "星🌠. 月!"]);
  });

  it("supports custom regex separators, ignores captures and leaves lastIndex unchanged", async () => {
    const { splitTextSemantically } = await load();
    const sentenceSplitRegex = /(\|+)/gu;
    sentenceSplitRegex.lastIndex = 3;
    const embedder = fake(topicVectors);
    expect(await splitTextSemantically("A|B||C|D", { embedder, sentenceSplitRegex, bufferSize: 0 })).toEqual(["A B", "C D"]);
    expect(embedder.embedBatch).toHaveBeenCalledExactlyOnceWith(["A", "B", "C", "D"], "document");
    expect(sentenceSplitRegex.lastIndex).toBe(3);
  });

  it("handles empty regex matches without splitting surrogate pairs or looping", async () => {
    const { splitTextSemantically } = await load();
    expect(await splitTextSemantically("😀😃😄😁", { embedder: fake(topicVectors), sentenceSplitRegex: /(?:)/ }))
      .toEqual(["😀 😃", "😄 😁"]);
  });

  it("merges undersized candidates forward and retains a short final remainder", async () => {
    const { splitTextSemantically } = await load();
    const text = "A. B. C. D. E.";
    // Distances [1, 0, 1, 0] -> candidate boundaries after A and C.
    const embedder = fake([[1, 0], [0, 1], [0, 1], [1, 0], [1, 0]]);
    expect(await splitTextSemantically(text, { embedder, breakpointAmount: 0, minChunkSize: 8 })).toEqual(["A. B. C.", "D. E."]);
    expect(await splitTextSemantically(text, { embedder, breakpointAmount: 0, minChunkSize: 100 })).toEqual([text]);
  });

  it("measures minChunkSize in Unicode code points, including join spaces", async () => {
    const { splitTextSemantically } = await load();
    const embedder = fake([[1, 0], [0, 1], [0, 1], [1, 0]]);
    expect(await splitTextSemantically("😀. B. C. D.", { embedder, breakpointAmount: 0, minChunkSize: 3 })).toEqual(["😀. B. C.", "D."]);
  });

  it("ignores every inherited option without invoking its getter", async () => {
    const { splitTextSemantically } = await load();
    const prototype = Object.fromEntries(["bufferSize", "breakpointType", "breakpointAmount", "numberOfChunks", "sentenceSplitRegex", "minChunkSize"]
      .map((key) => [key, undefined]));
    for (const key of Object.keys(prototype)) Object.defineProperty(prototype, key, { get() { throw new Error(`inherited ${key}`); } });
    const options = Object.assign(Object.create(prototype) as Options, { embedder: fake(topicVectors) });
    expect(await splitTextSemantically(topicText, options)).toEqual(["A. B.", "C. D."]);
    const missing = Object.create({ get embedder() { throw new Error("inherited embedder"); } }) as Options;
    await expect(splitTextSemantically(topicText, missing)).rejects.toThrow(/embedder/);
    expect(options.embedder.embedBatch).toHaveBeenCalledTimes(1);
  });

  it("requires an own embedBatch callback rather than an inherited callback", async () => {
    const { splitTextSemantically } = await load();
    const embedder = Object.create({ get embedBatch() { throw new Error("inherited callback executed"); } }) as Options["embedder"];
    await expect(splitTextSemantically(topicText, { embedder })).rejects.toThrow(/embedBatch/);
  });

  it.each([
    { bufferSize: -1 }, { bufferSize: 0.5 }, { bufferSize: Infinity },
    { breakpointAmount: NaN }, { breakpointAmount: -1 }, { breakpointAmount: 101 },
    { breakpointType: "gradient", breakpointAmount: 101 },
    { numberOfChunks: 0 }, { numberOfChunks: 1.5 }, { numberOfChunks: Infinity },
    { minChunkSize: -1 }, { minChunkSize: 0.5 }, { minChunkSize: Infinity }
  ])("rejects invalid numeric options before embedding: %j", async (invalid) => {
    const { splitTextSemantically } = await load();
    const embedder = fake(topicVectors);
    await expect(splitTextSemantically("", { embedder, ...invalid } as Options)).rejects.toThrow(RangeError);
    expect(embedder.embedBatch).not.toHaveBeenCalled();
  });

  it("rejects invalid mode, regex and embedder shapes", async () => {
    const { splitTextSemantically } = await load();
    for (const invalid of [{ breakpointType: "unknown" }, { sentenceSplitRegex: "x" }, { embedder: {} }]) {
      await expect(splitTextSemantically(topicText, { embedder: fake(topicVectors), ...invalid } as Options)).rejects.toThrow(TypeError);
    }
  });

  it.each([
    [], [[1, 0]], [[1, 0], [1], [1, 0], [1, 0]],
    [[1, 0], [NaN, 0], [1, 0], [1, 0]],
    [[1, 0], [Infinity, 0], [1, 0], [1, 0]], [[], [], [], []]
  ])("rejects malformed embedding batches: %j", async (...vectors) => {
    const { splitTextSemantically } = await load();
    await expect(splitTextSemantically(topicText, { embedder: fake(vectors as number[][]) })).rejects.toThrow(/embedding/i);
  });

  it("propagates embedder rejection without retrying or producing fallback chunks", async () => {
    const { splitTextSemantically } = await load();
    const failure = new Error("fake admission refusal");
    const embedder = { embedBatch: vi.fn().mockRejectedValue(failure) };
    await expect(splitTextSemantically(topicText, { embedder })).rejects.toBe(failure);
    expect(embedder.embedBatch).toHaveBeenCalledTimes(1);
  });
});

describe("splitDocumentsSemantically", () => {
  it("preserves document order and independently structuredClones metadata per chunk", async () => {
    const { splitDocumentsSemantically } = await load();
    const metadata: Record<string, unknown> = { nested: { tags: ["original"] }, date: new Date("2025-01-01") };
    metadata.self = metadata;
    const embedder = fake(topicVectors);
    const result = await splitDocumentsSemantically([{ pageContent: topicText, metadata }, { pageContent: "Last." }], { embedder });
    expect(result.map((doc) => doc.pageContent)).toEqual(["A. B.", "C. D.", "Last."]);
    expect(result[0]!.metadata.date).toBeInstanceOf(Date);
    expect(result[0]!.metadata.self).toBe(result[0]!.metadata);
    expect(result[1]!.metadata.self).toBe(result[1]!.metadata);
    (result[0]!.metadata.nested as { tags: string[] }).tags.push("changed");
    expect((metadata.nested as { tags: string[] }).tags).toEqual(["original"]);
    expect((result[1]!.metadata.nested as { tags: string[] }).tags).toEqual(["original"]);
    expect(result[2]!.metadata).toEqual({});
    expect(embedder.embedBatch).toHaveBeenCalledTimes(1);
  });

  it("copies only own enumerable metadata, retaining prototype-looking keys as data", async () => {
    const { splitDocumentsSemantically } = await load();
    const metadata = Object.create({ inherited: "ignore" }) as Record<string, unknown>;
    Object.defineProperty(metadata, "hidden", { value: "ignore" });
    Object.defineProperty(metadata, "__proto__", { value: { polluted: true }, enumerable: true });
    metadata.visible = 1;
    const [result] = await splitDocumentsSemantically([{ pageContent: "A.", metadata }], { embedder: fake([]) });
    expect(Object.keys(result!.metadata).sort()).toEqual(["__proto__", "visible"]);
    expect(Object.getPrototypeOf(result!.metadata)).toBe(Object.prototype);
    expect(result!.metadata.polluted).toBeUndefined();
  });

  it("ignores inherited document fields and inherited array entries", async () => {
    const { splitDocumentsSemantically } = await load();
    const doc = Object.assign(Object.create({ get metadata() { throw new Error("inherited metadata"); } }) as TextSplitterDocument,
      { pageContent: "A." });
    const embedder = fake([]);
    expect(await splitDocumentsSemantically([doc], { embedder })).toEqual([{ pageContent: "A.", metadata: {} }]);
    const inherited = Object.create({ get pageContent() { throw new Error("inherited content executed"); } }) as TextSplitterDocument;
    await expect(splitDocumentsSemantically([inherited], { embedder })).rejects.toThrow(/pageContent/);
    const docs = new Array<TextSplitterDocument>(1);
    Object.setPrototypeOf(docs, { 0: inherited });
    expect(await splitDocumentsSemantically(docs, { embedder })).toEqual([]);
  });

  it("returns no chunks for empty documents and propagates uncloneable metadata", async () => {
    const { splitDocumentsSemantically } = await load();
    const embedder = fake([]);
    expect(await splitDocumentsSemantically([], { embedder })).toEqual([]);
    expect(await splitDocumentsSemantically([{ pageContent: "" }], { embedder })).toEqual([]);
    await expect(splitDocumentsSemantically([{ pageContent: "A.", metadata: { callback: () => 1 } }], { embedder })).rejects.toThrow();
    expect(embedder.embedBatch).not.toHaveBeenCalled();
  });
});
