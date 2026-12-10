import { beforeAll, describe, expect, it } from "vitest";
import { estimateContextTokens } from "./context-budget.js";

// Deterministic contract fixtures, not live-provider or external benchmark evidence.
interface Tokenizer<T extends number | string = number | string> {
  encode(text: string): T[];
  decode(tokens: T[]): string;
}
interface Options<T extends number | string = number | string> {
  chunkSize: number;
  chunkOverlap?: number;
  tokenizer?: Tokenizer<T>;
}
interface Document {
  pageContent: string;
  metadata?: Record<string, unknown>;
}
interface Splitters {
  approximateTokenizer: Tokenizer<string>;
  splitTextByTokens<T extends number | string>(text: string, options: Options<T>): string[];
  splitDocumentsByTokens<T extends number | string>(docs: readonly Document[], options: Options<T>): Required<Document>[];
}

// Defer resolution so missing implementation produces individual named RED failures.
let api: Splitters;
beforeAll(async () => {
  const modulePath = "./token-splitter.js";
  try {
    api = await import(/* @vite-ignore */ modulePath) as Splitters;
  } catch (cause) {
    const missing = (): never => { throw new Error("Token splitter implementation is missing", { cause }); };
    api = { approximateTokenizer: { encode: missing, decode: missing }, splitTextByTokens: missing, splitDocumentsByTokens: missing };
  }
});

const codePoints: Tokenizer<string> = { encode: (text) => Array.from(text), decode: (tokens) => tokens.join("") };
const numeric: Tokenizer<number> = {
  encode: (text) => Array.from(text, (character) => character.codePointAt(0)!),
  decode: (tokens) => tokens.map((token) => String.fromCodePoint(token)).join("")
};
const split = <T extends number | string>(text: string, options: Options<T>) => api.splitTextByTokens(text, options);

const fixtures = ["", "  hello, world!\r\n\t", "abcdefghij", "你好世界。再见！", "😀😃𐐀a👩‍💻🇯🇵", "café naïve العربية", "\u0000\ud800x\udc00", "a! ".repeat(40)];

describe("approximateTokenizer", () => {
  it.each(fixtures)("round-trips exact UTF-16 text %j", (text) => {
    const tokens = api.approximateTokenizer.encode(text);
    expect(api.approximateTokenizer.decode(tokens)).toBe(text);
    expect(api.approximateTokenizer.encode(text)).toEqual(tokens);
    expect(tokens.every((token) => token.length > 0 && token.length <= 4)).toBe(true);
  });

  it("separates Unicode words, whitespace and punctuation with four-unit caps", () => {
    expect(api.approximateTokenizer.encode("hello, 世界!  \n😀"))
      .toEqual(["hell", "o", ",", " ", "世界", "!", "  \n", "😀"]);
    expect(api.approximateTokenizer.encode("abc𐐀de")).toEqual(["abc", "𐐀de"]);
  });

  it("satisfies the documented estimator tolerance excluding message overhead", () => {
    for (const text of [...fixtures, "x".repeat(100), "!".repeat(100), "😀".repeat(100), " ".repeat(100)]) {
      const estimate = estimateContextTokens([{ role: "user", content: text }]) - 4;
      const count = api.approximateTokenizer.encode(text).length;
      expect(count).toBeGreaterThanOrEqual(estimate);
      expect(count).toBeLessThanOrEqual(4 * estimate);
    }
    expect(api.approximateTokenizer.encode("x".repeat(100))).toHaveLength(25);
    expect(api.approximateTokenizer.encode("!".repeat(100))).toHaveLength(100);
  });

  it("rejects invalid direct tokenizer input and sparse token arrays", () => {
    expect(() => api.approximateTokenizer.encode(42 as unknown as string)).toThrow(TypeError);
    for (const tokens of [[1], new Array<string>(1), null]) {
      expect(() => api.approximateTokenizer.decode(tokens as string[])).toThrow(TypeError);
    }
  });
});

describe("splitTextByTokens", () => {
  it("uses fixed token windows, zero default overlap, and includes the last window", () => {
    expect(split("abcdefghij", { chunkSize: 2 })).toEqual(["abcdefgh", "ij"]);
    expect(split("abcdefgh", { chunkSize: 2 })).toEqual(["abcdefgh"]);
    expect(split("abcd", { chunkSize: 20 })).toEqual(["abcd"]);
    expect(split("", { chunkSize: 1 })).toEqual([]);
  });

  it("retains exact token overlap without a redundant trailing overlap-only chunk", () => {
    expect(split("abcdefghijklmnopqr", { chunkSize: 3, chunkOverlap: 1 }))
      .toEqual(["abcdefghijkl", "ijklmnopqr"]);
    expect(split("abcdefghij", { chunkSize: 4, chunkOverlap: 2, tokenizer: codePoints }))
      .toEqual(["abcd", "cdef", "efgh", "ghij"]);
    expect(split("abcde", { chunkSize: 3, chunkOverlap: 2, tokenizer: codePoints }))
      .toEqual(["abc", "bcd", "cde"]);
  });

  it("bounds every default chunk in tokens and preserves all untrimmed text", () => {
    for (const text of fixtures) {
      for (const chunkSize of [1, 2, 5]) {
        const chunks = split(text, { chunkSize });
        expect(chunks.join("")).toBe(text);
        expect(chunks.every((chunk) => api.approximateTokenizer.encode(chunk).length <= chunkSize)).toBe(true);
      }
    }
  });

  it("accepts string and numeric adapters and preserves their receiver", () => {
    expect(split("a😀你好b", { chunkSize: 3, chunkOverlap: 1, tokenizer: numeric }))
      .toEqual(["a😀你", "你好b"]);
    const tokenizer = {
      marker: "own receiver",
      encode(this: { marker: string }, text: string): string[] { expect(this.marker).toBe("own receiver"); return Array.from(text); },
      decode(this: { marker: string }, tokens: string[]): string { expect(this.marker).toBe("own receiver"); return tokens.join(""); }
    };
    expect(split("abc", { chunkSize: 2, tokenizer })).toEqual(["ab", "c"]);
  });

  it("never cuts emoji surrogate pairs in default windows including overlap", () => {
    const text = "abc𐐀de😀你好👩‍💻";
    for (const chunkSize of [1, 2, 3]) {
      for (const chunk of split(text, { chunkSize, chunkOverlap: chunkSize - 1 })) {
        expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(chunk)).toBe(false);
      }
    }
  });

  it("rejects unsafe UTF-16 adapter boundaries rather than widening strict windows", () => {
    const tokenizer = { encode: (text: string) => text.split(""), decode: (tokens: string[]) => tokens.join("") };
    expect(split("😀😃", { chunkSize: 2, tokenizer })).toEqual(["😀", "😃"]);
    expect(() => split("😀", { chunkSize: 1, tokenizer })).toThrow(RangeError);
    expect(() => split("😀😃", { chunkSize: 2, chunkOverlap: 1, tokenizer })).toThrow(RangeError);
  });

  it("rejects lossy byte-token decoding but accepts aligned byte windows", () => {
    const tokenizer = {
      encode: (text: string) => Array.from(new TextEncoder().encode(text)),
      decode: (tokens: number[]) => new TextDecoder().decode(Uint8Array.from(tokens))
    };
    expect(split("😀😃", { chunkSize: 4, tokenizer })).toEqual(["😀", "😃"]);
    expect(() => split("😀😃", { chunkSize: 3, tokenizer })).toThrow(RangeError);
    expect(() => split("😀😃", { chunkSize: 4, chunkOverlap: 1, tokenizer })).toThrow(RangeError);
  });

  it("validates decoded windows as well as full and boundary-segment round trips", () => {
    const tokenizer = { ...codePoints, decode: (tokens: string[]) => tokens.length === 3 ? "wrong" : tokens.join("") };
    expect(() => split("abcde", { chunkSize: 3, chunkOverlap: 1, tokenizer })).toThrow(RangeError);
    expect(() => split("abc", { chunkSize: 2, tokenizer: { ...codePoints, decode: () => "wrong" } })).toThrow(TypeError);
    expect(() => split("abc", { chunkSize: 2, tokenizer: { ...codePoints, decode: () => 1 as unknown as string } })).toThrow(TypeError);
  });

  it("isolates encoded arrays from decoder mutation", () => {
    const tokens = ["a", "b", "c", "d"];
    const tokenizer = { encode: () => tokens, decode: (window: string[]) => window.splice(0).join("") };
    expect(split("abcd", { chunkSize: 2, chunkOverlap: 1, tokenizer })).toEqual(["ab", "bc", "cd"]);
    expect(tokens).toEqual(["a", "b", "c", "d"]);
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, undefined, null, "2"])
    ("rejects invalid chunkSize %s even on empty text", (chunkSize) => {
      expect(() => split("", { chunkSize } as Options)).toThrow(RangeError);
    });

  it.each([-1, 3, 4, 0.5, NaN, Infinity, null, "1"])("rejects invalid chunkOverlap %s", (chunkOverlap) => {
    expect(() => split("", { chunkSize: 3, chunkOverlap } as Options)).toThrow(RangeError);
  });

  it("rejects invalid text and options objects", () => {
    for (const text of [null, undefined, 2, {}]) expect(() => split(text as string, { chunkSize: 1 })).toThrow(TypeError);
    for (const options of [null, undefined, 2, []]) expect(() => split("x", options as Options)).toThrow(TypeError);
  });

  it("ignores inherited options without invoking their getters", () => {
    const options = Object.create({
      get tokenizer() { throw new Error("inherited tokenizer"); },
      get chunkOverlap() { throw new Error("inherited overlap"); }
    }) as Options;
    options.chunkSize = 1;
    expect(split("abcdefgh", options)).toEqual(["abcd", "efgh"]);
    expect(() => split("x", Object.create({ get chunkSize() { throw new Error("inherited size"); } }) as Options)).toThrow(RangeError);
  });

  it("requires own callable tokenizer methods and rejects invalid supplied adapters", () => {
    for (const tokenizer of [null, 2, {}, { encode: 1, decode: codePoints.decode }, Object.create(codePoints)]) {
      expect(() => split("x", { chunkSize: 1, tokenizer } as Options)).toThrow(TypeError);
    }
    const inherited = Object.create({ get encode() { throw new Error("inherited encode"); } }) as Tokenizer;
    inherited.decode = codePoints.decode as Tokenizer["decode"];
    expect(() => split("x", { chunkSize: 1, tokenizer: inherited })).toThrow(TypeError);
  });

  it("rejects non-array, mixed, nonfinite, sparse and inherited token entries", () => {
    const inherited = new Array<string>(1);
    Object.setPrototypeOf(inherited, { 0: "x" });
    for (const tokens of [null, "abc", new Uint8Array([1]), [1, "x"], [NaN], [Infinity], [{}], new Array(1), inherited, []]) {
      const tokenizer = { encode: () => tokens, decode: () => "x" } as unknown as Tokenizer;
      expect(() => split("x", { chunkSize: 1, tokenizer })).toThrow(TypeError);
    }
  });
});

describe("splitDocumentsByTokens", () => {
  it("splits each document independently and clones metadata deeply per chunk", () => {
    const metadata = { nested: { tags: ["original"] }, date: new Date("2025-01-01") };
    const docs = [{ pageContent: "abcdefghij", metadata }, { pageContent: "z" }];
    const output = api.splitDocumentsByTokens(docs, { chunkSize: 2, tokenizer: codePoints });
    expect(output.map((doc) => doc.pageContent)).toEqual(["ab", "cd", "ef", "gh", "ij", "z"]);
    expect(output[0]!.metadata).toEqual(metadata);
    (output[0]!.metadata.nested as { tags: string[] }).tags.push("changed");
    expect(metadata.nested.tags).toEqual(["original"]);
    expect(output[1]!.metadata).toEqual(metadata);
    expect(output[5]!.metadata).toEqual({});
    expect(docs[0]!.pageContent).toBe("abcdefghij");
  });

  it("preserves metadata cycles and copies only own enumerable fields", () => {
    const metadata = Object.create({ get inherited() { throw new Error("inherited metadata field"); } }) as Record<string, unknown>;
    metadata.self = metadata;
    Object.defineProperty(metadata, "__proto__", { value: { data: true }, enumerable: true });
    Object.defineProperty(metadata, "hidden", { value: 1 });
    const output = api.splitDocumentsByTokens([{ pageContent: "abcdefgh", metadata }], { chunkSize: 1 });
    expect(output).toHaveLength(2);
    for (const doc of output) {
      expect(doc.metadata.self).toBe(doc.metadata);
      expect(Object.keys(doc.metadata).sort()).toEqual(["__proto__", "self"]);
      expect(Object.getPrototypeOf(doc.metadata)).toBe(Object.prototype);
    }
    expect(output[0]!.metadata).not.toBe(output[1]!.metadata);
  });

  it.each([
    ["direct buffer", () => new SharedArrayBuffer(1)],
    ["typed array", () => new Uint8Array(new SharedArrayBuffer(1))],
    ["data view", () => new DataView(new SharedArrayBuffer(1))]
  ] as const)("rejects shared-memory metadata: %s", (_name, makeValue) => {
    const value = makeValue();
    for (const metadata of [{ bytes: value }, value as unknown as Record<string, unknown>]) {
      expect(() => api.splitDocumentsByTokens([{ pageContent: "abcdefgh", metadata }], { chunkSize: 1 }))
        .toThrow(/metadata must not contain SharedArrayBuffer/);
    }
  });

  it.each(["map key", "map value", "set value", "error cause"])("rejects shared memory through cyclic nested graphs: %s", (location) => {
    const bytes = new Uint8Array(new SharedArrayBuffer(1));
    const metadata: Record<string, unknown> = {};
    const map = new Map<unknown, unknown>([[metadata, metadata]]);
    const set = new Set<unknown>([map, metadata]);
    metadata.nested = [{ map, set }];
    if (location === "map key") map.set(bytes, "shared");
    if (location === "map value") map.set("shared", bytes);
    if (location === "set value") set.add(bytes);
    if (location === "error cause") set.add(new Error("shared", { cause: bytes }));
    expect(() => api.splitDocumentsByTokens([{ pageContent: "abcdefgh", metadata }], { chunkSize: 1 }))
      .toThrow(/metadata must not contain SharedArrayBuffer/);
  });

  it("keeps ordinary buffer graphs independent without reading caller prototypes", () => {
    const bytes = new Uint8Array([1]);
    const metadata = Object.create({ get shared() { throw new Error("inherited shared memory"); } }) as Record<string, unknown>;
    const map = new Map<unknown, unknown>([[metadata, bytes]]);
    Object.defineProperty(map, "entries", { get() { throw new Error("caller entries"); } });
    metadata.map = map;
    metadata.set = new Set([metadata]);
    metadata.bytes = bytes;
    const output = api.splitDocumentsByTokens([{ pageContent: "abcdefgh", metadata }], { chunkSize: 1 });
    expect(output).toHaveLength(2);
    const first = output[0]!.metadata;
    (first.bytes as Uint8Array)[0] = 2;
    expect(bytes[0]).toBe(1);
    expect((output[1]!.metadata.bytes as Uint8Array)[0]).toBe(1);
    expect((first.map as Map<unknown, unknown>).get(first)).toBe(first.bytes);
    expect((first.set as Set<unknown>).has(first)).toBe(true);
  });

  it("validates every chunk clone when an own metadata getter changes values", () => {
    let reads = 0;
    const metadata = { get bytes() { return ++reads === 1 ? new Uint8Array(1) : new Uint8Array(new SharedArrayBuffer(1)); } };
    expect(() => api.splitDocumentsByTokens([{ pageContent: "abcdefgh", metadata }], { chunkSize: 1 }))
      .toThrow(/metadata must not contain SharedArrayBuffer/);
    expect(reads).toBe(2);
  });

  it("ignores inherited document metadata and rejects inherited content", () => {
    const doc = Object.create({ get metadata() { throw new Error("inherited metadata"); } }) as Document;
    doc.pageContent = "abc";
    expect(api.splitDocumentsByTokens([doc], { chunkSize: 1 })).toEqual([{ pageContent: "abc", metadata: {} }]);
    const inherited = Object.create({ get pageContent() { throw new Error("inherited content"); } }) as Document;
    expect(() => api.splitDocumentsByTokens([inherited], { chunkSize: 1 })).toThrow(TypeError);
  });

  it("validates document arrays, own entries, metadata and options on empty input", () => {
    for (const docs of [null, {}, [null], [{ pageContent: 1 }], new Array(1)]) {
      expect(() => api.splitDocumentsByTokens(docs as Document[], { chunkSize: 1 })).toThrow(TypeError);
    }
    for (const metadata of [null, 1, "x", []]) {
      expect(() => api.splitDocumentsByTokens([{ pageContent: "", metadata } as Document], { chunkSize: 1 })).toThrow(TypeError);
    }
    expect(() => api.splitDocumentsByTokens([], { chunkSize: 0 })).toThrow(RangeError);
    expect(() => api.splitDocumentsByTokens([{ pageContent: "x", metadata: { callback: () => 1 } }], { chunkSize: 1 })).toThrow();
  });

  it("omits empty contents but preserves whitespace and applies custom overlap", () => {
    expect(api.splitDocumentsByTokens([], { chunkSize: 1 })).toEqual([]);
    expect(api.splitDocumentsByTokens([{ pageContent: "" }, { pageContent: "  " }], { chunkSize: 1 }))
      .toEqual([{ pageContent: "  ", metadata: {} }]);
    expect(api.splitDocumentsByTokens([{ pageContent: "abc" }, { pageContent: "de" }], { chunkSize: 2, chunkOverlap: 1, tokenizer: numeric })
      .map((doc) => doc.pageContent)).toEqual(["ab", "bc", "de"]);
  });
});
