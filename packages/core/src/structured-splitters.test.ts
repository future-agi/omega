import { beforeAll, describe, expect, it } from "vitest";
import type { JsonObject, JsonValue } from "./types.js";

// Deterministic contract fixtures, not live/external LangChain parity evidence.
interface JsonOptions {
  maxChunkSize?: number;
  minChunkSize?: number;
  convertLists?: boolean;
}
interface HtmlOptions {
  headers: readonly (readonly [string, string])[];
  returnEachElement?: boolean;
}
interface Document {
  pageContent: string;
  metadata: Record<string, string>;
}
interface Splitters {
  splitJson(value: JsonValue, options?: JsonOptions): JsonObject[];
  splitJsonText(value: JsonValue, options?: JsonOptions): string[];
  splitHtmlByHeaders(html: string, options: HtmlOptions): Document[];
}

// Collect named tests even before the implementation exists on the RED commit.
let api: Splitters;
beforeAll(async () => {
  const modulePath = "./structured-splitters.js";
  try {
    api = await import(/* @vite-ignore */ modulePath) as Splitters;
  } catch (cause) {
    const missing = (): never => { throw new Error("Structured splitter implementation is missing", { cause }); };
    api = { splitJson: missing, splitJsonText: missing, splitHtmlByHeaders: missing };
  }
});

const headers = [["h1", "Header 1"], ["h2", "Header 2"], ["h3", "Header 3"]] as const;
const html = (text: string, options: HtmlOptions = { headers }) => api.splitHtmlByHeaders(text, options);

function leaves(value: JsonValue, path: string[] = []): [string[], JsonValue][] {
  if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length > 0) {
    return Object.keys(value).flatMap((key) => leaves(value[key]!, [...path, key]));
  }
  return [[path, value]];
}

describe("splitJson", () => {
  it("bounds actual serialized chunks including repeated nested paths", () => {
    const value = { longParent: { inner: { a: "123456", b: "789012", c: "345678" } }, end: true };
    const chunks = api.splitJson(value, { maxChunkSize: 50 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => JSON.stringify(chunk).length <= 50)).toBe(true);
    expect(chunks.flatMap((chunk) => leaves(chunk))).toEqual(leaves(value));
  });

  it("preserves depth-first key paths and empty containers", () => {
    const value = { a: { first: 1, second: 2 }, b: {}, c: [], d: null };
    const chunks = api.splitJson(value, { maxChunkSize: 24 });
    expect(chunks.flatMap((chunk) => leaves(chunk))).toEqual(leaves(value));
    expect(api.splitJson({})).toEqual([{}]);
  });

  it("isolates an indivisible oversize leaf from both neighboring leaves", () => {
    const huge = "x".repeat(100);
    expect(api.splitJson({ a: 1, nest: { huge }, b: 2 }, { maxChunkSize: 30 }))
      .toEqual([{ a: 1 }, { nest: { huge } }, { b: 2 }]);
    expect(api.splitJson({ veryLongParentPath: { a: 1, b: 2 } }, { maxChunkSize: 10 }))
      .toEqual([{ veryLongParentPath: { a: 1 } }, { veryLongParentPath: { b: 2 } }]);
  });

  it("keeps arrays indivisible by default and recursively converts them on request", () => {
    const value = { rows: [{ word: "alpha" }, { word: "bravo" }], empty: [] };
    expect(api.splitJson(value, { maxChunkSize: 35 })).toEqual([{ rows: value.rows }, { empty: [] }]);
    const converted = api.splitJson(value, { maxChunkSize: 35, convertLists: true });
    expect(converted).toEqual([{ rows: { "0": { word: "alpha" } } }, { rows: { "1": { word: "bravo" } } }, { empty: {} }]);
    expect(converted.every((chunk) => JSON.stringify(chunk).length <= 35)).toBe(true);
  });

  it("counts UTF-16 serialized code units including escapes, not code points or bytes", () => {
    const value = { a: "😀", b: "é", c: "\n\"" };
    expect(api.splitJson(value, { maxChunkSize: 17 })).toEqual([{ a: "😀" }, { b: "é" }, { c: "\n\"" }]);
    expect(api.splitJson({ a: "😀" }, { maxChunkSize: 10 })).toEqual([{ a: "😀" }]);
    expect(api.splitJsonText(value, { maxChunkSize: 17 }).every((chunk) => chunk.length <= 17)).toBe(true);
  });

  it("uses minChunkSize as a soft flush target without violating maxChunkSize", () => {
    const value = { a: "1234567890", nested: { b: "1234", c: "5678" } };
    expect(api.splitJson(value, { maxChunkSize: 40, minChunkSize: 0 }))
      .toEqual([{ a: "1234567890" }, { nested: { b: "1234", c: "5678" } }]);
    expect(api.splitJson(value, { maxChunkSize: 40, minChunkSize: 40 }))
      .toEqual([{ a: "1234567890", nested: { b: "1234" } }, { nested: { c: "5678" } }]);
  });

  it("wraps scalar and unconverted array roots while converting root array indices", () => {
    expect(api.splitJson(null)).toEqual([{ value: null }]);
    expect(api.splitJson("text")).toEqual([{ value: "text" }]);
    expect(api.splitJson([1, 2])).toEqual([{ value: [1, 2] }]);
    expect(api.splitJson([1, 2], { convertLists: true })).toEqual([{ "0": 1, "1": 2 }]);
  });

  it("returns deterministic independent chunks and matching JSON text", () => {
    const rows = Object.freeze([Object.freeze({ a: 1 })]);
    const input = Object.freeze({ rows, nested: Object.freeze({ b: 2 }) }) as unknown as JsonValue;
    const options = Object.freeze({ maxChunkSize: 30 });
    const first = api.splitJson(input, options);
    expect(api.splitJsonText(input, options)).toEqual(first.map((chunk) => JSON.stringify(chunk)));
    expect(api.splitJson(input, options)).toEqual(first);
    (first[0]!.rows as JsonObject[])[0]!.a = 9;
    expect(rows[0]!.a).toBe(1);
    expect(api.splitJson(input, options)[0]!.rows).toEqual([{ a: 1 }]);
  });

  it("treats prototype-sensitive JSON keys as data and ignores inherited values", () => {
    const input = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":1},"toString":2}') as JsonObject;
    Object.setPrototypeOf(input, { inherited: 3 });
    const chunks = api.splitJson(input, { maxChunkSize: 32 });
    expect(chunks.flatMap((chunk) => leaves(chunk))).toEqual(leaves(input));
    expect(chunks.every((chunk) => Object.getPrototypeOf(chunk) === Object.prototype)).toBe(true);
    expect(Object.hasOwn(chunks[0]!, "__proto__")).toBe(true);
    expect(Object.hasOwn({}, "polluted")).toBe(false);
  });

  it.each([Object.prototype, Array.prototype])("ignores inherited serialization hooks for chunk sizing and text", (prototype: object) => {
    const previous = Object.getOwnPropertyDescriptor(prototype, "toJSON");
    let calls = 0;
    let texts: string[] = [];
    let chunks: JsonObject[] = [];
    Object.defineProperty(prototype, "toJSON", { configurable: true, get() { calls++; return () => "hooked"; } });
    try {
      texts = api.splitJsonText({ rows: [1, { a: 2 }], toJSON: "ordinary data" });
      chunks = api.splitJson({ a: "abcdefgh", b: "abcdefgh" }, { maxChunkSize: 10 });
    } finally {
      if (previous) Object.defineProperty(prototype, "toJSON", previous);
      else Reflect.deleteProperty(prototype, "toJSON");
    }
    expect(calls).toBe(0);
    expect(texts).toEqual(['{"rows":[1,{"a":2}],"toJSON":"ordinary data"}']);
    expect(chunks).toEqual([{ a: "abcdefgh" }, { b: "abcdefgh" }]);
  });

  it("does not inherit accessor fields when defining JSON data or HTML metadata", () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "get");
    let chunks: JsonObject[] = [];
    let documents: Document[] = [];
    Object.defineProperty(Object.prototype, "get", { configurable: true, value: undefined });
    try {
      chunks = api.splitJson({ a: 1 });
      documents = html("<h1>Title</h1><p>Body</p>");
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "get", previous);
      else Reflect.deleteProperty(Object.prototype, "get");
    }
    expect(chunks).toEqual([{ a: 1 }]);
    expect(documents).toEqual([{ pageContent: "Body", metadata: { "Header 1": "Title" } }]);
  });

  it("reads only own JSON options without invoking inherited getters", () => {
    const options = Object.create({
      get maxChunkSize() { throw new Error("inherited max"); },
      get minChunkSize() { throw new Error("inherited min"); },
      get convertLists() { throw new Error("inherited conversion"); }
    }) as JsonOptions;
    expect(api.splitJson({ rows: [1, 2] }, options)).toEqual([{ rows: [1, 2] }]);
  });

  it.each([0, -1, 1.5, NaN, Infinity])("rejects invalid maxChunkSize %s", (maxChunkSize) => {
    expect(() => api.splitJson({}, { maxChunkSize })).toThrow(RangeError);
  });

  it.each([-1, 11, 1.5, NaN, Infinity])("rejects invalid minChunkSize %s", (minChunkSize) => {
    expect(() => api.splitJson({}, { maxChunkSize: 10, minChunkSize })).toThrow(RangeError);
  });

  it("rejects nonboolean convertLists", () => {
    expect(() => api.splitJson({}, { convertLists: "yes" as unknown as boolean })).toThrow(TypeError);
  });
});

describe("splitHtmlByHeaders", () => {
  it("groups text beneath the active nested header chain and resets descendants", () => {
    expect(html("<p>Intro</p><h1>A</h1><p>One</p><p>Two</p><h2>B</h2><p>Three</p><h3>C</h3>Four<h2>D</h2>Five<h1>E</h1>Six"))
      .toEqual([
        { pageContent: "Intro", metadata: {} },
        { pageContent: "One\n\nTwo", metadata: { "Header 1": "A" } },
        { pageContent: "Three", metadata: { "Header 1": "A", "Header 2": "B" } },
        { pageContent: "Four", metadata: { "Header 1": "A", "Header 2": "B", "Header 3": "C" } },
        { pageContent: "Five", metadata: { "Header 1": "A", "Header 2": "D" } },
        { pageContent: "Six", metadata: { "Header 1": "E" } }
      ]);
  });

  it("decodes named and numeric entities once in text and header metadata", () => {
    expect(html("<h1>A &amp; B</h1><p>&lt; &gt; &quot; &#39; &#65; &#x1F600; &nbsp; &unknown; &amp;lt; &#0; &#xD800;</p>"))
      .toEqual([{ pageContent: "< > \" ' A 😀 &unknown; &lt; � �", metadata: { "Header 1": "A & B" } }]);
  });

  it("suppresses comments, script and style including misleading tags and comparisons", () => {
    expect(html('<h1>Safe<script>"<h2>Fake</h2>"</script></h1><p>A</p><!-- <h1>bad</h1> --><SCRIPT>if (a < b) x="<p>bad";</SCRIPT><style>.x:before {content:"<h1>bad"}</style><p>B</p>'))
      .toEqual([{ pageContent: "A\n\nB", metadata: { "Header 1": "Safe" } }]);
    expect(html("<p>visible</p><script>unclosed <p>hidden")).toEqual([{ pageContent: "visible", metadata: {} }]);
  });

  it.each(["script", "style"])("suppresses slash-terminated %s contents through close or EOF", (tag) => {
    expect(html(`<${tag}/>hidden <h1>Fake</h1></${tag}><p>Visible</p>`))
      .toEqual([{ pageContent: "Visible", metadata: {} }]);
    expect(html(`<p>Visible</p><${tag}/>hidden <p>Still hidden</p>`))
      .toEqual([{ pageContent: "Visible", metadata: {} }]);
  });

  it.each([
    ["script", "/"], ["script", ' data-x=">"'],
    ["style", "/"], ["style", ' data-x=">"']
  ])("resumes visible text after raw %s closer with suffix %s", (tag, suffix) => {
    expect(html(`<${tag}>hidden</${tag}extra>still hidden</${tag}${suffix}><p>Visible</p>`, { headers: [] }))
      .toEqual([{ pageContent: "Visible", metadata: {} }]);
  });

  it.each([false, true])("ignores heading self-closing slashes with returnEachElement=%s", (returnEachElement) => {
    for (const tag of ["h1", "h2", "h3", "h4", "h5", "h6"]) {
      for (const suffix of ["/", " data-path=/guide/"]) {
        expect(html(`<${tag}${suffix}>Title</${tag}><p>Body</p><p>More</p>`, {
          headers: [[tag, "Heading"]], returnEachElement
        })).toEqual(returnEachElement
          ? [{ pageContent: "Body", metadata: { Heading: "Title" } }, { pageContent: "More", metadata: { Heading: "Title" } }]
          : [{ pageContent: "Body\n\nMore", metadata: { Heading: "Title" } }]);
      }
    }
  });

  it("tolerates uppercase, quoted tag delimiters, stray closing and unclosed tags", () => {
    expect(html('<!doctype html></stray><H1 data-note="a > b">Title<p>First<p>Second<h2>Sub<p>Third'))
      .toEqual([
        { pageContent: "First\n\nSecond", metadata: { "Header 1": "Title" } },
        { pageContent: "Third", metadata: { "Header 1": "Title", "Header 2": "Sub" } }
      ]);
    expect(html("2 < 3 &amp; 4 > 1")).toEqual([{ pageContent: "2 < 3 & 4 > 1", metadata: {} }]);
  });

  it("returns each block text run without duplicated descendant or inline text", () => {
    expect(html("<h1>A <em>title</em></h1><div>Before<p>One <b>bold</b> end</p><div><p>Two<br>lines</p></div>After</div>", { headers, returnEachElement: true }))
      .toEqual([
        { pageContent: "Before", metadata: { "Header 1": "A title" } },
        { pageContent: "One bold end", metadata: { "Header 1": "A title" } },
        { pageContent: "Two lines", metadata: { "Header 1": "A title" } },
        { pageContent: "After", metadata: { "Header 1": "A title" } }
      ]);
  });

  it("keeps inline adjacency, collapses whitespace and omits header-only or empty documents", () => {
    expect(html("<p> a<b>b</b>c  \n d </p>")).toEqual([{ pageContent: "abc d", metadata: {} }]);
    expect(html("<h1>Only</h1><p> </p>")).toEqual([]);
    expect(html("")).toEqual([]);
    expect(html("<h2>Ordinary</h2><p>Body</p>", { headers: [] })).toEqual([{ pageContent: "Ordinary\n\nBody", metadata: {} }]);
  });

  it("handles skipped heading levels and repeated headings without stale descendants", () => {
    expect(html("<h3>Deep</h3>A<h1>Root</h1>B<h2>Child</h2>C<h1>Root</h1>D"))
      .toEqual([
        { pageContent: "A", metadata: { "Header 3": "Deep" } },
        { pageContent: "B", metadata: { "Header 1": "Root" } },
        { pageContent: "C", metadata: { "Header 1": "Root", "Header 2": "Child" } },
        { pageContent: "D", metadata: { "Header 1": "Root" } }
      ]);
  });

  it("does not mutate frozen header mappings and returns independent metadata", () => {
    const options = Object.freeze({ headers: Object.freeze([Object.freeze(["h1", "__proto__"] as const)]), returnEachElement: true });
    const docs = html("<h1>A</h1><p>One</p><p>Two</p>", options);
    expect(docs).toEqual([{ pageContent: "One", metadata: { ["__proto__"]: "A" } }, { pageContent: "Two", metadata: { ["__proto__"]: "A" } }]);
    expect(Object.getPrototypeOf(docs[0]!.metadata)).toBe(Object.prototype);
    docs[0]!.metadata.__proto__ = "changed";
    expect(docs[1]!.metadata.__proto__).toBe("A");
  });

  it("ignores inherited returnEachElement and requires own headers", () => {
    const options = Object.assign(Object.create({ get returnEachElement() { throw new Error("inherited"); } }) as HtmlOptions, { headers });
    expect(html("<p>A</p><p>B</p>", options)).toEqual([{ pageContent: "A\n\nB", metadata: {} }]);
    expect(() => html("", Object.create({ headers }) as HtmlOptions)).toThrow(TypeError);
  });

  it("rejects inherited header list and tuple entries without reading their getters", () => {
    for (const tupleIndex of [0, 1]) {
      const tuple = ["h1", "Title"];
      delete tuple[tupleIndex];
      Object.setPrototypeOf(tuple, Object.create(Array.prototype, { [tupleIndex]: { get() { throw new Error("inherited tuple"); } } }));
      expect(() => html("", { headers: [tuple as unknown as [string, string]] })).toThrow(TypeError);
    }
    const list = new Array<readonly [string, string]>(1);
    Object.setPrototypeOf(list, Object.create(Array.prototype, { "0": { get() { throw new Error("inherited list"); } } }));
    expect(() => html("", { headers: list })).toThrow(TypeError);
  });

  it("validates header tags, unique mappings and the element flag", () => {
    for (const invalid of [[["p", "P"]], [["h7", "H"]], [["h1", ""]], [["h1", "A"], ["h1", "B"]], [["h1", "A"], ["h2", "A"]]]) {
      expect(() => html("", { headers: invalid as [string, string][] })).toThrow(TypeError);
    }
    expect(() => html("", { headers, returnEachElement: 1 as unknown as boolean })).toThrow(TypeError);
  });
});
