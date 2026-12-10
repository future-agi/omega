import { beforeAll, describe, expect, it } from "vitest";
import { splitTextRecursive, type TextSplitterOptions } from "./text-splitters.js";
import type { CodeSplitterOptions } from "./language-splitters.js";
import { setOwn } from "./own-fields.js";

// Deterministic local fixtures, not live-provider or external parity evidence.
const languages = [
  "markdown", "python", "js", "ts", "html", "java", "go", "rust", "ruby", "php", "cpp", "csharp", "sol",
  "latex", "proto", "rst", "scala", "swift", "kotlin", "lua", "haskell", "cobol", "elixir", "perl", "powershell", "c"
] as const;
type Language = typeof languages[number];
type Options = Omit<TextSplitterOptions, "separators" | "keepSeparator">;
interface Splitters {
  separatorsForLanguage(language: Language): readonly string[];
  splitCodeRecursive(text: string, language: Language, options: Options): string[];
}

// Collect named RED failures even before the implementation file exists.
let api: Splitters;
beforeAll(async () => {
  const modulePath = "./language-splitters.js";
  try {
    api = await import(/* @vite-ignore */ modulePath) as Splitters;
  } catch (cause) {
    const missing = (): never => { throw new Error("Language splitter implementation is missing", { cause }); };
    api = { separatorsForLanguage: missing, splitCodeRecursive: missing };
  }
});

const fallback = ["\n\n", "\n", " ", ""];
describe("separatorsForLanguage", () => {
  it("preserves the upstream python separator order", () => {
    expect(api.separatorsForLanguage("python")).toEqual(["\nclass ", "\ndef ", "\n\tdef ", ...fallback]);
  });
  it("uses the documented upstream js approximation for ts in exact order", () => {
    expect(api.separatorsForLanguage("ts")).toEqual([
      "\nfunction ", "\nconst ", "\nlet ", "\nvar ", "\nclass ", "\nif ", "\nfor ", "\nwhile ",
      "\nswitch ", "\ncase ", "\ndefault ", ...fallback
    ]);
  });
  it("preserves the upstream literal markdown separator order", () => {
    expect(api.separatorsForLanguage("markdown")).toEqual([
      "\n## ", "\n### ", "\n#### ", "\n##### ", "\n###### ", "```\n\n",
      "\n\n***\n\n", "\n\n---\n\n", "\n\n___\n\n", ...fallback
    ]);
  });
  it("preserves the upstream html separator order", () => {
    expect(api.separatorsForLanguage("html")).toEqual([
      "<body>", "<div>", "<p>", "<br>", "<li>", "<h1>", "<h2>", "<h3>", "<h4>", "<h5>", "<h6>",
      "<span>", "<table>", "<tr>", "<td>", "<th>", "<ul>", "<ol>", "<header>", "<footer>", "<nav>",
      "<head>", "<style>", "<script>", "<meta>", "<title>", " ", ""
    ]);
  });
  it.each(languages)("returns fresh frozen literal presets for %s", (language) => {
    const first = api.separatorsForLanguage(language);
    const second = api.separatorsForLanguage(language);
    expect(first).not.toBe(second);
    expect(first).toEqual(second);
    expect(Object.isFrozen(first)).toBe(true);
    expect(first.length).toBeGreaterThan(1);
    expect(first.every((separator) => typeof separator === "string")).toBe(true);
    expect(first.at(-1)).toBe("");
    expect(() => (first as string[]).push("poison")).toThrow(TypeError);
    expect(api.separatorsForLanguage(language)).toEqual(second);
  });
  it.each(["unknown", "constructor", "__proto__", "toString", "hasOwnProperty", "Python", ""])(
    "rejects %s with RangeError listing every valid name", (name) => {
      const call = () => api.separatorsForLanguage(name as Language);
      expect(call).toThrow(RangeError);
      try { call(); } catch (error) {
        expect(error).toBeInstanceOf(RangeError);
        for (const language of languages) expect((error as Error).message.split(/[, :]+/u)).toContain(language);
      }
      expect(() => api.splitCodeRecursive("", name as Language, { chunkSize: 10 })).toThrow(RangeError);
    }
  );
  it("documents closest-preset aliases without changing upstream order", () => {
    for (const [alias, base] of [["ts", "js"], ["c", "cpp"], ["csharp", "java"], ["kotlin", "scala"]] as const) {
      expect(api.separatorsForLanguage(alias)).toEqual(api.separatorsForLanguage(base));
    }
  });
});

describe("splitCodeRecursive", () => {
  it("splits python classes before functions and keeps their prefixes", () => {
    expect(api.splitCodeRecursive("class A:\n pass\nclass B:\n pass", "python", { chunkSize: 18, chunkOverlap: 0 }))
      .toEqual(["class A:\n pass", "class B:\n pass"]);
    expect(api.splitCodeRecursive("def a():\n pass\ndef b():\n pass", "python", { chunkSize: 18, chunkOverlap: 0 }))
      .toEqual(["def a():\n pass", "def b():\n pass"]);
  });
  it.each(["##", "###", "####", "#####", "######"])("splits actual markdown %s headings, not regex strings", (heading) => {
    const first = `${heading} One\nalpha`;
    const second = `${heading} Two\nbeta`;
    expect(api.splitCodeRecursive(`${first}\n${second}`, "markdown", { chunkSize: 20, chunkOverlap: 0 }))
      .toEqual([first, second]);
  });
  it.each(languages)("delegates %s literally with start retention and Unicode size bounds", (language) => {
    const text = "😀abc\nclass Example:\n  value = 12\n## Heading\n<p>text</p>\n";
    const options = { chunkSize: 9, chunkOverlap: 0, stripWhitespace: false };
    const chunks = api.splitCodeRecursive(text, language, options);
    expect(chunks).toEqual(splitTextRecursive(text, {
      ...options, separators: api.separatorsForLanguage(language), keepSeparator: "start"
    }));
    expect(chunks.join("")).toBe(text);
    expect(chunks.every((chunk) => Array.from(chunk).length <= 9)).toBe(true);
    expect(api.splitCodeRecursive("", language, options)).toEqual([]);
  });
  it("preserves nonenumerable own options, overlap, whitespace and custom measurement", () => {
    const options = Object.create(null) as Options;
    const values = { chunkSize: 4, chunkOverlap: 1, stripWhitespace: false,
      lengthFunction: (value: string) => Array.from(value).length * 2 };
    for (const [key, value] of Object.entries(values)) Object.defineProperty(options, key, { value });
    Object.freeze(options);
    expect(api.splitCodeRecursive(" abcdef ", "python", options)).toEqual(splitTextRecursive(" abcdef ", {
      ...values, separators: api.separatorsForLanguage("python"), keepSeparator: "start"
    }));
    expect(api.splitCodeRecursive("abcdef", "python", { chunkSize: 3, chunkOverlap: 1 }))
      .toEqual(["abc", "cde", "ef"]);
  });
  it("ignores inherited getters and caller-overridden methods", () => {
    const fail = () => { throw new Error("must not be read"); };
    const prototype = Object.create(null) as Record<string, unknown>;
    for (const key of ["chunkOverlap", "lengthFunction", "stripWhitespace", "separators", "keepSeparator"])
      Object.defineProperty(prototype, key, { get: fail });
    const options = Object.create(prototype) as Options;
    Object.defineProperties(options, { chunkSize: { value: 10 }, hasOwnProperty: { value: fail },
      propertyIsEnumerable: { value: fail }, unrelated: { get: fail } });
    expect(api.splitCodeRecursive("  abc  ", "python", options)).toEqual(["abc"]);
    const inheritedSize = Object.create({ get chunkSize() { return fail(); } }) as Options;
    expect(() => api.splitCodeRecursive("abc", "python", inheritedSize)).toThrow(RangeError);
  });
  it("does not read or honor caller separators and keepSeparator overrides", () => {
    const options = { chunkSize: 10, chunkOverlap: 0, stripWhitespace: false };
    Object.defineProperties(options, {
      separators: { get() { throw new Error("unexpected separators"); } },
      keepSeparator: { get() { throw new Error("unexpected retention"); } }
    });
    expect(api.splitCodeRecursive("aaa\nbbb\nccc", "python", options)).toEqual(["aaa\nbbb", "\nccc"]);
  });
  it.each(["get", "set"])("ignores inherited descriptor field %s when forwarding options", (key) => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
    if (previous) Object.setPrototypeOf(previous, null);
    let chunks: string[] | undefined;
    let failure: unknown;
    try {
      setOwn(Object.prototype, key, () => undefined);
      chunks = api.splitCodeRecursive("abc", "python", { chunkSize: 10 });
    } catch (error) {
      failure = error;
    } finally {
      if (previous) Object.defineProperty(Object.prototype, key, previous);
      else Reflect.deleteProperty(Object.prototype, key);
    }
    expect(failure).toBeUndefined();
    expect(chunks).toEqual(["abc"]);
  });
  it("retains the underlying splitter validation", () => {
    for (const chunkSize of [0, -1, 0.5, NaN, Infinity])
      expect(() => api.splitCodeRecursive("", "js", { chunkSize })).toThrow(RangeError);
    expect(() => api.splitCodeRecursive("abc", "js", { chunkSize: 3, chunkOverlap: 3 })).toThrow(RangeError);
    expect(() => api.splitCodeRecursive("a", "js", { chunkSize: 3, lengthFunction: () => NaN })).toThrow(RangeError);
  });
});

describe("CodeSplitterOptions type", () => {
  it("does not offer isSeparatorRegex, since the language presets are literal", () => {
    const accepted: CodeSplitterOptions = { chunkSize: 100 };
    // @ts-expect-error isSeparatorRegex is not a code splitter option
    const rejected: CodeSplitterOptions = { chunkSize: 100, isSeparatorRegex: true };
    expect(accepted.chunkSize).toBe(100);
    expect(rejected.chunkSize).toBe(100);
  });
});
