import { beforeAll, describe, expect, it, vi } from "vitest";

// These are deterministic contract fixtures, not live/external LangChain evidence.
interface Options {
  chunkSize: number;
  chunkOverlap?: number;
  separators?: readonly string[];
  keepSeparator?: boolean | "start" | "end";
  isSeparatorRegex?: boolean;
  stripWhitespace?: boolean;
  lengthFunction?: (text: string) => number;
  addStartIndex?: boolean;
}
interface Document {
  pageContent: string;
  metadata?: Record<string, unknown>;
}
interface Splitters {
  splitTextRecursive(text: string, options: Options): string[];
  splitTextByCharacter(text: string, options: Options): string[];
  splitDocuments(docs: readonly Document[], options: Options): Document[];
}

// Defer resolution so the tests are collected and fail individually on RED.
let api: Splitters;
beforeAll(async () => {
  const modulePath = "./text-splitters.js";
  try {
    api = await import(/* @vite-ignore */ modulePath) as Splitters;
  } catch (cause) {
    const missing = (): never => { throw new Error("Text splitter implementation is missing", { cause }); };
    api = { splitTextRecursive: missing, splitTextByCharacter: missing, splitDocuments: missing };
  }
});

const recursive = (text: string, options: Options) => api.splitTextRecursive(text, options);
const character = (text: string, options: Options) => api.splitTextByCharacter(text, options);

describe("splitTextRecursive", () => {
  it("uses paragraph, line, word, then code-point fallback in order", () => {
    expect(recursive("aa\n\nbb cc\nddddd", { chunkSize: 4, chunkOverlap: 0 }))
      .toEqual(["aa", "bb", "cc", "ddd", "dd"]);
  });

  it("merges short atoms and retains a whole-atom overlap", () => {
    expect(recursive("aa bb cc dd", { chunkSize: 8, chunkOverlap: 3 }))
      .toEqual(["aa bb cc", "cc dd"]);
    expect(recursive("abcdefghij", { chunkSize: 4, chunkOverlap: 2 }))
      .toEqual(["abcd", "cdef", "efgh", "ghij"]);
  });

  it("caps default overlap below small chunk sizes and at 200", () => {
    expect(recursive("abcd", { chunkSize: 3 })).toEqual(["abc", "bcd"]);
    expect(recursive("ab", { chunkSize: 1 })).toEqual(["a", "b"]);
    const docs = api.splitDocuments([{ pageContent: "a".repeat(502) }], { chunkSize: 300, addStartIndex: true });
    expect(docs.map((doc) => doc.metadata?.startIndex)).toEqual([0, 100, 200, 300]);
  });

  it.each([
    [true, ["aa", "|bb", "|cc"]],
    ["start", ["aa", "|bb", "|cc"]],
    ["end", ["aa|", "bb|", "cc"]],
    [false, ["aa", "bb", "cc"]]
  ] as const)("supports keepSeparator=%s", (keepSeparator, expected) => {
    expect(recursive("aa|bb|cc", { chunkSize: 3, chunkOverlap: 0, separators: ["|"], keepSeparator }))
      .toEqual(expected);
  });

  it("retains adjacent, leading and trailing literal separators", () => {
    expect(recursive("|a||b|", { chunkSize: 2, chunkOverlap: 0, separators: ["|", ""], stripWhitespace: false }))
      .toEqual(["|a", "|", "|b", "|"]);
  });

  it("uses literal separators rather than regex patterns", () => {
    expect(recursive("aa.*bb.*cc", { chunkSize: 4, chunkOverlap: 0, separators: [".*"], keepSeparator: false }))
      .toEqual(["aa", "bb", "cc"]);
  });

  it("permits only one indivisible oversize atom when separators are exhausted", () => {
    expect(recursive("longword x y", { chunkSize: 3, chunkOverlap: 0, separators: [" "], keepSeparator: false }))
      .toEqual(["longword", "x y"]);
    expect(recursive("longword", { chunkSize: 3, separators: [] })).toEqual(["longword"]);
    expect(recursive("longword", { chunkSize: 3, chunkOverlap: 0, separators: [" ", ""] }))
      .toEqual(["lon", "gwo", "rd"]);
  });

  it("strips whitespace by default and can preserve it", () => {
    expect(recursive("  hello  ", { chunkSize: 30 })).toEqual(["hello"]);
    expect(recursive("  hello  ", { chunkSize: 30, stripWhitespace: false })).toEqual(["  hello  "]);
    expect(recursive(" \n\t ", { chunkSize: 30 })).toEqual([]);
  });
});

describe("splitTextByCharacter", () => {
  it("defaults to paragraph splitting without recursive fallback", () => {
    expect(character("aaa bbb\n\ncc\n\ndd", { chunkSize: 4, chunkOverlap: 0 }))
      .toEqual(["aaa bbb", "cc", "dd"]);
  });

  it("uses only the first configured separator and rejoins within chunks", () => {
    expect(character("aa bb cc dd", { chunkSize: 5, chunkOverlap: 2, separators: [" ", ""] }))
      .toEqual(["aa bb", "bb cc", "cc dd"]);
    expect(character("abcdef", { chunkSize: 2, separators: [" ", ""] })).toEqual(["abcdef"]);
  });

  it.each([
    [false, ["aa", "bb", "cc"]],
    [true, ["aa", "|bb", "|cc"]],
    ["start", ["aa", "|bb", "|cc"]],
    ["end", ["aa|", "bb|", "cc"]]
  ] as const)("supports keepSeparator=%s", (keepSeparator, expected) => {
    expect(character("aa|bb|cc", { chunkSize: 3, chunkOverlap: 0, separators: ["|"], keepSeparator }))
      .toEqual(expected);
  });

  it("uses paragraph default for an empty separator list", () => {
    expect(character("aa\n\nbb", { chunkSize: 2, separators: [] })).toEqual(["aa", "bb"]);
  });

  it("ignores an inherited first separator on an empty separator list", () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "0");
    let chunks: string[];
    try {
      Object.defineProperty(Object.prototype, "0", { value: "|", writable: true, configurable: true });
      chunks = character("a|b", { chunkSize: 1, chunkOverlap: 0, separators: [] });
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "0", previous);
      else Reflect.deleteProperty(Object.prototype, "0");
    }
    expect(chunks).toEqual(["a|b"]);
  });
});

describe.each([["recursive", recursive], ["character", character]] as const)("%s shared contracts", (_name, split) => {
  it("returns no chunks for empty input", () => {
    expect(split("", { chunkSize: 5 })).toEqual([]);
  });

  it("counts code points and never cuts an emoji pair", () => {
    expect(split("😀😃😄😁", { chunkSize: 2, chunkOverlap: 1, separators: [""] }))
      .toEqual(["😀😃", "😃😄", "😄😁"]);
    expect(split("😀a😀b", { chunkSize: 1, chunkOverlap: 0, separators: ["\ud83d", ""] }))
      .toEqual(_name === "recursive" ? ["😀", "a", "😀", "b"] : ["😀a😀b"]);
  });

  it("counts default-length atoms without repeatedly scanning growing prefixes", () => {
    const text = "a😀".repeat(4_000);
    const counter = vi.spyOn(Array, "from");
    let chunks: string[];
    let scanned = 0;
    try {
      chunks = split(text, { chunkSize: 8_001, chunkOverlap: 0, separators: [""] });
      for (const [input] of counter.mock.calls) {
        if (typeof input === "string") scanned += input.length;
      }
    } finally {
      counter.mockRestore();
    }
    expect(chunks).toEqual([text]);
    expect(scanned).toBeLessThanOrEqual(text.length * 4);
  });

  it("measures actual merged text for a non-additive custom length", () => {
    const lengthFunction = (text: string) => text.length ** 2;
    const chunks = split("abcdef", { chunkSize: 4, chunkOverlap: 1, separators: [""], lengthFunction });
    expect(chunks).toEqual(["ab", "bc", "cd", "de", "ef"]);
    expect(chunks.every((chunk) => lengthFunction(chunk) <= 4)).toBe(true);
  });

  it("keeps the default window equivalent to an explicit code-point measure", () => {
    for (const text of ["|😀a||b😀|", "  aa bb cc  ", "a\n\nb\ncccc", "😀abcdef😀"]) {
      for (const chunkSize of [1, 3, 7]) {
        for (const keepSeparator of [false, true, "start", "end"] as const) {
          for (const stripWhitespace of [false, true]) {
            const options: Options = { chunkSize, chunkOverlap: Math.min(2, chunkSize - 1),
              keepSeparator, stripWhitespace, separators: ["|", " ", ""] };
            expect(split(text, options)).toEqual(split(text, {
              ...options, lengthFunction: (value) => Array.from(value).length
            }));
          }
        }
      }
    }
  });

  it("measures separator costs with a custom word counter", () => {
    const lengthFunction = (text: string) => text.trim() ? text.trim().split(/\s+/u).length : 0;
    expect(split("one two three four", { chunkSize: 2, chunkOverlap: 1, separators: [" "], keepSeparator: false, lengthFunction }))
      .toEqual(["one two", "two three", "three four"]);
  });

  it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid chunkSize %s", (chunkSize) => {
    expect(() => split("", { chunkSize })).toThrow(RangeError);
  });

  it.each([-1, 3, 4, 0.5, NaN, Infinity])("rejects invalid chunkOverlap %s", (chunkOverlap) => {
    expect(() => split("x", { chunkSize: 3, chunkOverlap })).toThrow(RangeError);
  });

  it("rejects nonfinite or negative custom lengths", () => {
    for (const value of [NaN, Infinity, -1]) {
      expect(() => split("a", { chunkSize: 2, lengthFunction: () => value })).toThrow(RangeError);
    }
  });

  it("ignores inherited options, including class and custom prototypes", () => {
    const options = Object.create({ chunkOverlap: -1, separators: ["x"], keepSeparator: false, stripWhitespace: false,
      lengthFunction: () => { throw new Error("inherited callback"); } }) as Options;
    options.chunkSize = 10;
    expect(split("  abc  ", options)).toEqual(["abc"]);
    class InheritedSize { get chunkSize(): number { throw new Error("inherited chunkSize"); } }
    expect(() => split("abc", new InheritedSize())).toThrow(RangeError);
  });
});

describe("splitDocuments", () => {
  it("tracks repeated overlapping text by source span, not first-match search", () => {
    const docs = api.splitDocuments([{ pageContent: "aaaaaaaa" }], { chunkSize: 3, chunkOverlap: 2, addStartIndex: true });
    expect(docs.map((doc) => doc.pageContent)).toEqual(Array(6).fill("aaa"));
    expect(docs.map((doc) => doc.metadata?.startIndex)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it("adjusts stripped whitespace offsets and resets offsets per document", () => {
    const docs = api.splitDocuments([{ pageContent: "  aa\n\n  aa  " }, { pageContent: "  aa" }],
      { chunkSize: 4, chunkOverlap: 0, addStartIndex: true });
    expect(docs.map((doc) => [doc.pageContent, doc.metadata?.startIndex])).toEqual([["aa", 2], ["aa", 8], ["aa", 2]]);
  });

  it("reports UTF-16 source offsets while chunk sizes count code points", () => {
    const docs = api.splitDocuments([{ pageContent: "😀a😀a" }], { chunkSize: 2, chunkOverlap: 0, addStartIndex: true });
    expect(docs.map((doc) => [doc.pageContent, doc.metadata?.startIndex])).toEqual([["😀a", 0], ["😀a", 3]]);
  });

  it("clones metadata deeply and independently for each output chunk", () => {
    const metadata = { nested: { tags: ["original"] }, date: new Date("2025-01-01"), startIndex: 99 };
    const docs = api.splitDocuments([{ pageContent: "abcdef", metadata }], { chunkSize: 3, chunkOverlap: 0 });
    expect(docs[0]?.metadata).toEqual(metadata);
    expect(docs[0]?.metadata?.date).toBeInstanceOf(Date);
    (docs[0]?.metadata?.nested as { tags: string[] }).tags.push("changed");
    expect(metadata.nested.tags).toEqual(["original"]);
    expect((docs[1]?.metadata?.nested as { tags: string[] }).tags).toEqual(["original"]);
    expect(api.splitDocuments([{ pageContent: "abc", metadata }], { chunkSize: 3, addStartIndex: true })[0]?.metadata?.startIndex).toBe(0);
  });

  it("preserves cyclic root references while independently annotating each clone", () => {
    const metadata: Record<string, unknown> = { startIndex: 99 };
    metadata.self = metadata;
    metadata.nested = { root: metadata };
    metadata.map = new Map([["root", metadata]]);
    const docs = api.splitDocuments([{ pageContent: "abcdef", metadata }],
      { chunkSize: 3, chunkOverlap: 0, addStartIndex: true });
    expect(docs).toHaveLength(2);
    for (const [index, doc] of docs.entries()) {
      const clone = doc.metadata!;
      expect(clone).not.toBe(metadata);
      expect(clone.self).toBe(clone);
      expect((clone.nested as { root: unknown }).root).toBe(clone);
      expect((clone.map as Map<string, unknown>).get("root")).toBe(clone);
      expect(clone.startIndex).toBe(index * 3);
    }
    expect(docs[0]!.metadata).not.toBe(docs[1]!.metadata);
    expect(metadata.startIndex).toBe(99);
    expect(metadata.self).toBe(metadata);
  });

  it("copies only own enumerable metadata and handles prototype-looking keys as data", () => {
    const metadata = Object.create({ inherited: "ignore" }) as Record<string, unknown>;
    Object.defineProperty(metadata, "hidden", { value: "ignore" });
    Object.defineProperty(metadata, "__proto__", { value: { polluted: true }, enumerable: true });
    Object.defineProperty(metadata, "constructor", { value: "ordinary data", enumerable: true });
    metadata.visible = { value: 1 };
    const result = api.splitDocuments([{ pageContent: "abc", metadata }], { chunkSize: 3 })[0]?.metadata;
    expect(Object.keys(result ?? {}).sort()).toEqual(["__proto__", "constructor", "visible"]);
    expect(Object.hasOwn(result ?? {}, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Reflect.get(result ?? {}, "polluted")).toBeUndefined();
  });

  it("ignores inherited document metadata and addStartIndex", () => {
    const doc = Object.create({ get metadata() { throw new Error("inherited metadata"); } }) as Document;
    doc.pageContent = "abc";
    const options = Object.create({ addStartIndex: true }) as Options;
    options.chunkSize = 3;
    expect(api.splitDocuments([doc], options)).toEqual([{ pageContent: "abc", metadata: {} }]);
    const inheritedContent = Object.create({ get pageContent() { throw new Error("inherited pageContent"); } }) as Document;
    expect(() => api.splitDocuments([inheritedContent], options)).toThrow(TypeError);
  });

  it("returns no documents for empty input or empty contents", () => {
    expect(api.splitDocuments([], { chunkSize: 2 })).toEqual([]);
    expect(api.splitDocuments([{ pageContent: "" }, { pageContent: "  " }], { chunkSize: 2 })).toEqual([]);
  });
});

describe("regex separators (isSeparatorRegex)", () => {
  const sentences = "One two. Three four! Five six? Seven.";

  it("recursive splitting cuts at a lookbehind sentence boundary", () => {
    expect(api.splitTextRecursive(sentences, {
      chunkSize: 12, chunkOverlap: 0, separators: ["(?<=[.!?])\\s+", ""], isSeparatorRegex: true, keepSeparator: false
    })).toEqual(["One two.", "Three four!", "Five six?", "Seven."]);
  });

  it("recursive splitting cuts before numbered headings with a lookahead", () => {
    expect(api.splitTextRecursive("Intro\n1. Alpha\n2. Beta", {
      chunkSize: 12, chunkOverlap: 0, separators: ["\\n(?=\\d+\\. )", ""], isSeparatorRegex: true, keepSeparator: false
    })).toEqual(["Intro", "1. Alpha", "2. Beta"]);
  });

  it("a zero-width separator ends the search and cuts between the pieces", () => {
    expect(api.splitTextRecursive("HelloWorldFoo", {
      chunkSize: 6, chunkOverlap: 0, separators: ["(?=[A-Z])", ""], isSeparatorRegex: true, keepSeparator: "start"
    })).toEqual(["Hello", "World", "Foo"]);
  });

  it("keepSeparator start and end attach the matched text to the right or left atom", () => {
    const base = { chunkSize: 2, chunkOverlap: 0, separators: ["[.;]"], isSeparatorRegex: true };
    expect(api.splitTextRecursive("a.b;c", { ...base, keepSeparator: "end" })).toEqual(["a.", "b;", "c"]);
    expect(api.splitTextRecursive("a.b;c", { ...base, keepSeparator: "start" })).toEqual(["a", ".b", ";c"]);
  });

  it("falls back through a list of patterns, then to code points", () => {
    expect(api.splitTextRecursive("aa bb\n\n\ncc", {
      chunkSize: 5, chunkOverlap: 0, separators: ["\\n{2,}", "\\s+", ""], isSeparatorRegex: true, keepSeparator: false
    })).toEqual(["aa bb", "cc"]);
  });

  it("character splitting uses a regex separator", () => {
    expect(api.splitTextByCharacter("a , b;c", {
      chunkSize: 1, chunkOverlap: 0, separators: ["\\s*[,;]\\s*"], isSeparatorRegex: true
    })).toEqual(["a", "b", "c"]);
  });

  it("splitDocuments reports the start index of a regex-split chunk", () => {
    const [first, second] = api.splitDocuments([{ pageContent: "One two. Three four." }], {
      chunkSize: 11, chunkOverlap: 0, separators: ["(?<=\\.)\\s+", ""], isSeparatorRegex: true, keepSeparator: false, addStartIndex: true
    });
    expect([first?.pageContent, first?.metadata?.startIndex]).toEqual(["One two.", 0]);
    expect([second?.pageContent, second?.metadata?.startIndex]).toEqual(["Three four.", 9]);
  });

  it("never cuts inside a surrogate pair", () => {
    const chunks = api.splitTextRecursive("a\u{1F600}b", { chunkSize: 1, chunkOverlap: 0, separators: [".", ""], isSeparatorRegex: true, keepSeparator: false });
    expect(chunks.join("")).toContain("\u{1F600}");
    for (const chunk of chunks) expect(chunk.isWellFormed()).toBe(true);
  });

  it("separators stay literal by default and with isSeparatorRegex false", () => {
    for (const isSeparatorRegex of [undefined, false]) {
      const options: Options = { chunkSize: 2, chunkOverlap: 0, separators: ["."], keepSeparator: false, ...(isSeparatorRegex === undefined ? {} : { isSeparatorRegex }) };
      expect(api.splitTextRecursive("a.b.c", options)).toEqual(["a", "b", "c"]);
      // "." is a literal dot here: no dot in the text, so nothing is cut; as a pattern it would match every character.
      expect(api.splitTextRecursive("axbxc", options)).toEqual(["axbxc"]);
    }
  });

  it("an inherited isSeparatorRegex is ignored", () => {
    const options = Object.create({ isSeparatorRegex: true }) as Options;
    Object.assign(options, { chunkSize: 2, chunkOverlap: 0, separators: ["."], keepSeparator: false });
    expect(api.splitTextRecursive("axbxc", options)).toEqual(["axbxc"]);
  });

  it("refuses a non-boolean flag and a pattern that does not compile, naming the option", () => {
    expect(() => api.splitTextRecursive("abc", { chunkSize: 2, isSeparatorRegex: "yes" as never })).toThrow(/isSeparatorRegex/);
    expect(() => api.splitTextRecursive("abc", { chunkSize: 2, separators: ["("], isSeparatorRegex: true })).toThrow(/separators\[0\]/);
    expect(() => api.splitTextRecursive("abc", { chunkSize: 2, separators: ["("], isSeparatorRegex: true })).toThrow(SyntaxError);
  });

  it("keepSeparator false rejoins atoms with the first non-empty text the pattern matched", () => {
    const options = { chunkSize: 12, chunkOverlap: 0, separators: ["\\s+"], isSeparatorRegex: true, keepSeparator: false };
    // The three spaces before "Four." become the first match, one space.
    expect(api.splitTextRecursive("One. Two.  Three.   Four.", options)).toEqual(["One. Two.", "Three. Four."]);
    expect(api.splitTextByCharacter("a  b c   d", { ...options, chunkSize: 20 })).toEqual(["a  b  c  d"]);
  });

  it("a zero-width match at the start does not decide the rejoin text", () => {
    expect(api.splitTextRecursive("Hello big World", {
      chunkSize: 20, chunkOverlap: 0, separators: [" ?(?=[A-Z])", ""], isSeparatorRegex: true, keepSeparator: false
    })).toEqual(["Hello big World"]);
  });

  it("a match that starts inside a surrogate pair is skipped and the search goes on", () => {
    expect(api.splitTextRecursive("a\u{1F600}b", {
      chunkSize: 1, chunkOverlap: 0, separators: ["\\uDE00b|b", ""], isSeparatorRegex: true, keepSeparator: false
    }).join("")).toContain("\u{1F600}");
    const chunks = api.splitTextRecursive("a\u{1F600}b", { chunkSize: 1, chunkOverlap: 0, separators: ["\\uDE00b|b"], isSeparatorRegex: true, keepSeparator: false });
    expect(chunks).toEqual(["a\u{1F600}"]);
  });

  it("the same options give the same chunks on a second call", () => {
    const options = { chunkSize: 12, chunkOverlap: 0, separators: ["(?<=[.!?])\\s+", ""], isSeparatorRegex: true, keepSeparator: false };
    const first = api.splitTextRecursive("One two. Three four! Five six? Seven.", options);
    expect(api.splitTextRecursive("One two. Three four! Five six? Seven.", options)).toEqual(first);
  });
});
