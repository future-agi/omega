import { spawnSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";

// Keep RED collectible when the new module does not yet exist.
let parsers: typeof import("./output-parsers.js");
beforeAll(async () => {
  const modulePath = "./output-parsers.js";
  try { parsers = await import(modulePath); } catch { /* Each named test asserts the missing contract. */ }
});

function safeFailure(parse: (text: string) => unknown, text: string) {
  expect(parsers).toBeDefined();
  let caught: unknown;
  try { parse(text); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(parsers.OutputParserError);
  const error = caught as InstanceType<typeof parsers.OutputParserError>;
  expect(error.message).toBe("Failed to parse output.");
  expect(error.inputLength).toBe(text.length);
  expect(Object.hasOwn(error, "text")).toBe(false);
  expect(Object.hasOwn(error, "cause")).toBe(false);
  if (text.trim()) {
    expect(error.message).not.toContain(text);
    expect(error.stack).not.toContain(text);
    expect(JSON.stringify(error)).not.toContain(text);
  }
  return error;
}

describe("commaSeparatedListParser", () => {
  it("trims items, drops empties and preserves unicode", () => {
    expect(parsers.commaSeparatedListParser().parse(" café, , 東京, naïve ,")).toEqual(["café", "東京", "naïve"]);
  });
  it("supports quoted commas, escaped quotes and multiline fields", () => {
    expect(parsers.commaSeparatedListParser().parse('"a,b", "say ""hi""", "line\nbreak"')).toEqual(["a,b", 'say "hi"', "line\nbreak"]);
  });
  it("strips a surrounding code fence", () => {
    expect(parsers.commaSeparatedListParser().parse('```csv\n"a,b", c\n```')).toEqual(["a,b", "c"]);
  });
  it.each(["\r", "\r\n"])("normalizes %j line endings before detecting CSV fences", (newline) => {
    expect(parsers.commaSeparatedListParser().parse(`\`\`\`csv${newline}a,b${newline}\`\`\``)).toEqual(["a", "b"]);
  });
  it.each(["", " \n ", ",,", "```\n\n```"])("returns an empty list for %j", (text) => {
    expect(parsers.commaSeparatedListParser().parse(text)).toEqual([]);
  });
  it.each(['"secret,unfinished', '"closed"trailing', 'unquoted"secret'])('safely rejects malformed quoting %j', (text) => {
    safeFailure(parsers.commaSeparatedListParser().parse, text);
  });
  it("has stable comma-separated format instructions", () => {
    const parser = parsers.commaSeparatedListParser();
    expect(parser.formatInstructions()).toMatch(/comma-separated/i);
    expect(parser.formatInstructions()).toBe(parser.formatInstructions());
  });
});

for (const [factory, text, instruction] of [
  ["numberedListParser", "Intro\n1. café\n  2) 東京\n3. \nnot an item\n4. last", /numbered/i],
  ["markdownListParser", "Intro\n- café\n  * 東京\n- \nnot an item\n* last", /markdown/i]
] as const) {
  describe(factory, () => {
    it("extracts marked nonempty lines in order, including unicode", () => {
      expect(parsers[factory]().parse(text)).toEqual(["café", "東京", "last"]);
    });
    it("strips fenced output", () => {
      expect(parsers[factory]().parse(`\`\`\`text\n${text}\n\`\`\``)).toEqual(["café", "東京", "last"]);
    });
    it.each(["\r", "\r\n"])("normalizes %j line endings before splitting list lines and detecting fences", (newline) => {
      const source = text.replace(/\n/g, newline);
      expect(parsers[factory]().parse(source)).toEqual(["café", "東京", "last"]);
      expect(parsers[factory]().parse(`\`\`\`text${newline}${source}${newline}\`\`\``)).toEqual(["café", "東京", "last"]);
    });
    it.each(["", "plain prose", "```\n```"])("returns no items for %j", (value) => {
      expect(parsers[factory]().parse(value)).toEqual([]);
    });
    it("provides stable format instructions", () => {
      const parser = parsers[factory]();
      expect(parser.formatInstructions()).toMatch(instruction);
      expect(parser.formatInstructions()).toBe(parser.formatInstructions());
    });
  });
}

describe("enumParser", () => {
  it("matches exact trimmed values with unicode and fences", () => {
    const parser = parsers.enumParser(["yes", "東京"] as const);
    expect(parser.parse(" yes \n")).toBe("yes");
    expect(parser.parse("```text\n東京\n```")).toBe("東京");
  });
  it.each(["", "YES", "secret-invalid-value"])("safely rejects %j with separate allowed values", (text) => {
    const error = safeFailure(parsers.enumParser(["yes", "no"]).parse, text);
    expect(error.allowedValues).toEqual(["yes", "no"]);
    expect(Object.isFrozen(error.allowedValues)).toBe(true);
  });
  it("snapshots configuration and includes allowed values only in instructions/metadata", () => {
    const values = ["yes", "東京"];
    const parser = parsers.enumParser(values);
    values[0] = "changed";
    expect(parser.parse("yes")).toBe("yes");
    expect(parser.formatInstructions()).toContain('"yes"');
    expect(parser.formatInstructions()).toContain('"東京"');
    expect(parser.formatInstructions()).not.toContain("changed");
  });
  it("does not admit inherited array entries", () => {
    const values = new Array<string>(1);
    Object.setPrototypeOf(values, { 0: "inherited" });
    safeFailure(parsers.enumParser(values).parse, "inherited");
  });
  it("supports an explicitly allowed empty string and an empty allowed set", () => {
    expect(parsers.enumParser([""]).parse(" ")).toBe("");
    safeFailure(parsers.enumParser([]).parse, "secret");
  });
});

describe("datetimeParser", () => {
  it.each([
    ["2024-02-29T12:34:56Z", "2024-02-29T12:34:56.000Z"],
    ["2024-03-01T00:30:00+02:30", "2024-02-29T22:00:00.000Z"],
    ["2024-02-29T23:30:00.123-02:00", "2024-03-01T01:30:00.123Z"],
    ["0000-02-29T00:00:00Z", "0000-02-29T00:00:00.000Z"]
  ])("parses timezone-qualified ISO datetime %s", (text, expected) => {
    expect(parsers.datetimeParser({ format: "iso" }).parse(text).toISOString()).toBe(expected);
  });
  it("accepts a fenced datetime and supplies stable ISO instructions", () => {
    const parser = parsers.datetimeParser();
    expect(parser.parse("```\n2024-02-29T00:00:00Z\n```")).toBeInstanceOf(Date);
    expect(parser.formatInstructions()).toMatch(/ISO-8601/);
    expect(parser.formatInstructions()).toMatch(/offset|Z/);
  });
  it.each(["", "東京", "2023-02-29T00:00:00Z", "1900-02-29T00:00:00Z", "2024-04-31T00:00:00Z", "2024-00-01T00:00:00Z", "2024-01-00T00:00:00Z", "2024-01-01T24:00:00Z", "2024-01-01T00:60:00Z", "2024-01-01T00:00:60Z", "2024-01-01T00:00:00+24:00", "2024-01-01T00:00:00+01:60", "2024-01-01", "2024-01-01T00:00:00"])("rejects invalid datetime %j without retaining text", (text) => {
    safeFailure(parsers.datetimeParser().parse, text);
  });
  it("reads a self-deleting own format getter once without exposing the prototype", () => {
    let reads = 0;
    const options = Object.create({ get format() { throw new Error("prototype read"); } }) as { format?: "iso" };
    Object.defineProperty(options, "format", {
      configurable: true,
      get() { reads += 1; delete options.format; return "iso"; }
    });
    expect(parsers.datetimeParser(options).parse("2000-02-29T00:00:00Z")).toBeInstanceOf(Date);
    expect(reads).toBe(1);
  });
  it("ignores inherited format options without reading getters", () => {
    const options = Object.create({ get format() { throw new Error("prototype read"); } }) as { format?: "iso" };
    expect(parsers.datetimeParser(options).parse("2000-02-29T00:00:00Z")).toBeInstanceOf(Date);
  });
});

describe("regexParser", () => {
  it("maps positional captures including unicode and fences", () => {
    expect(parsers.regexParser(/^(\S+)=(\d+)$/u, ["name", "count"]).parse("```text\n東京=42\n```")).toEqual({ name: "東京", count: "42" });
  });
  it("rejects sparse positional keys with a fixed configuration error", () => {
    const keys = new Array<string>(2);
    keys[1] = "second-private-key";
    const error = safeFailure(() => parsers.regexParser(/(a)(b)/, keys), "");
    expect(error.message).not.toContain(keys[1]);
    expect(error.stack).not.toContain(keys[1]);
    expect(JSON.stringify(error)).not.toContain(keys[1]);
  });
  it("rejects inherited key indexes without reading their getters", () => {
    const keys = new Array<string>(2);
    keys[1] = "second";
    let reads = 0;
    Object.setPrototypeOf(keys, { get 0() { reads += 1; return "inherited"; } });
    safeFailure(() => parsers.regexParser(/(a)(b)/, keys), "");
    expect(reads).toBe(0);
  });
  it("preserves dense positional indexes and accepts empty keys", () => {
    expect(parsers.regexParser(/(a)(b)/, ["first", "second"]).parse("ab")).toEqual({ first: "a", second: "b" });
    expect(parsers.regexParser(/(a)(b)/, []).parse("ab")).toEqual({});
  });
  it("prefers matching own named groups and falls back to positional groups", () => {
    expect(parsers.regexParser(/(?<second>\w+):(\d+)/, ["second", "number"]).parse("abc:42")).toEqual({ second: "abc", number: "42" });
    expect(parsers.regexParser(/(?<b>\w+):(?<a>\w+)/, ["a", "b"]).parse("left:right")).toEqual({ a: "right", b: "left" });
  });
  it("does not mutate caller lastIndex or depend on previous parses", () => {
    const re = /(\w+)/gy;
    re.lastIndex = 99;
    const parser = parsers.regexParser(re, ["value"]);
    expect(parser.parse("first")).toEqual({ value: "first" });
    expect(parser.parse("second")).toEqual({ value: "second" });
    expect(re.lastIndex).toBe(99);
  });
  it("uses empty strings for unmatched optional or absent groups", () => {
    expect(parsers.regexParser(/(a)(b)?/, ["a", "b", "c"]).parse("a")).toEqual({ a: "a", b: "", c: "" });
  });
  it("handles dangerous output keys as own data properties", () => {
    const result = parsers.regexParser(/(a)(b)(c)/, ["__proto__", "constructor", "toString"]).parse("abc");
    expect(Object.keys(result)).toEqual(["__proto__", "constructor", "toString"]);
    expect(Object.getOwnPropertyDescriptor(result, "__proto__")?.value).toBe("a");
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  });
  it.each(["", "secret-no-match"])("safely rejects no match for %j", (text) => {
    safeFailure(parsers.regexParser(/(\d+)/, ["number"]).parse, text);
  });
  it("snapshots keys and provides stable regex instructions", () => {
    const keys = ["value"];
    const parser = parsers.regexParser(/(\d+)/g, keys);
    const instructions = parser.formatInstructions();
    keys[0] = "changed";
    parser.parse("42");
    expect(instructions).toContain("(\\d+)");
    expect(instructions).toContain("value");
    expect(parser.formatInstructions()).toBe(instructions);
    expect(parser.parse("42")).toEqual({ value: "42" });
  });
});

describe("xmlParser", () => {
  it("returns a root with ordered child objects, preserving repeated siblings and nested arrays", () => {
    expect(parsers.xmlParser().parse("<root><item>one</item><nested><value>東京</value></nested><item>two</item></root>")).toEqual({ root: [{ item: "one" }, { nested: [{ value: "東京" }] }, { item: "two" }] });
  });
  it("decodes standard and numeric entities exactly once", () => {
    expect(parsers.xmlParser().parse("<root>&lt;&gt;&amp;&quot;&apos;&#65;&#x1F642;&amp;lt;</root>")).toEqual({ root: '<>&"\'A🙂&lt;' });
  });
  it("tolerates outside text, XML declarations, comments, attributes and fences", () => {
    expect(parsers.xmlParser().parse('```xml\nexplanation\n<?xml version="1.0"?><!-- before --><root attr="a>b"><item x="ignored"> café </item><!-- ignore --></root> after <broken\n```')).toEqual({ root: [{ item: "café" }] });
  });
  it.each([
    "Comparison: 1 < 2.\n",
    "Comparison: 1 < 2. > 0.\n",
    "Literal <\"unclosed quote before ",
    "Literal << ",
    "Non-name starts: <2 <́ <‿ <\u{F0000} "
  ])("skips non-element less-than signs in pre-root prose without swallowing the root: %j", (prose) => {
    expect(parsers.xmlParser().parse(`${prose}<root>ok</root>`)).toEqual({ root: "ok" });
    expect(parsers.xmlParser().parse(`${prose}<\u{10000}>ok</\u{10000}>`)).toEqual({ "\u{10000}": "ok" });
  });
  it.each([
    'Comparison: 1 < 2. <!DOCTYPE root SYSTEM "file:///secret"><root/>',
    'Comparison: 1 < 2. <!ENTITY x "secret"><root/>',
    "<root>Comparison: 1 < 2.</root>",
    "<root><2>bad</2></root>",
    "<root><́>bad</́></root>"
  ])("preserves declaration and inside-root malformed-markup rejection after prose skipping: %j", (text) => {
    safeFailure(parsers.xmlParser().parse, text);
  });
  it("rejects a 200000-ampersand XML leaf with OutputParserError in under 500ms", () => {
    // Bound even the quadratic RED implementation; measure parsing, not process startup.
    const moduleUrl = new URL("./output-parsers.ts", import.meta.url).href;
    const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
      import { xmlParser, OutputParserError } from ${JSON.stringify(moduleUrl)};
      const text = "<root>" + "&".repeat(200000) + "</root>";
      const start = performance.now();
      try { xmlParser().parse(text); }
      catch (error) {
        console.log(JSON.stringify({ safe: error instanceof OutputParserError,
          message: error.message, inputLength: error.inputLength, elapsed: performance.now() - start }));
      }
    `], { encoding: "utf8", timeout: 2000 });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const failure = JSON.parse(result.stdout) as { safe: boolean; message: string; inputLength: number; elapsed: number };
    expect(failure.safe).toBe(true);
    expect(failure.message).toBe("Failed to parse output.");
    expect(failure.inputLength).toBe(200013);
    expect(failure.elapsed).toBeLessThan(500);
  });
  it("handles leaf roots, self-closing elements, CDATA and mixed content", () => {
    expect(parsers.xmlParser().parse("<root/>")).toEqual({ root: "" });
    expect(parsers.xmlParser().parse("<root><![CDATA[<raw>&text]]></root>")).toEqual({ root: "<raw>&text" });
    expect(parsers.xmlParser().parse("<root>ignored<a/>tail<b>value</b></root>")).toEqual({ root: [{ a: "" }, { b: "value" }] });
    expect(parsers.xmlParser().parse("<東京>café</東京>")).toEqual({ 東京: "café" });
  });
  it.each(["café", "aͯ", "a‿", "a⁀", "‌name", "、name", "\u{10000}", "\u{1F600}", "\u{EFFFF}"])("accepts XML names for elements and attributes: %j", (name) => {
    expect(parsers.xmlParser().parse(`<${name}>value</${name}>`)).toEqual({ [name]: "value" });
    expect(parsers.xmlParser().parse(`<root ${name}="value">ok</root>`)).toEqual({ root: "ok" });
  });
  it.each(["́name", "‿name", ";", "\u{F0000}", "\uD800", "\uDC00"])("rejects invalid XML names for elements and attributes: %j", (name) => {
    safeFailure(parsers.xmlParser().parse, `<${name}>value</${name}>`);
    safeFailure(parsers.xmlParser().parse, `<root ${name}="value">ok</root>`);
  });
  it.each(['"', "'"])("allows CDATA end delimiters inside %s-quoted attributes", (quote) => {
    expect(parsers.xmlParser().parse(`<root note=${quote}]]>${quote}>ok</root>`)).toEqual({ root: "ok" });
  });
  it("rejects literal CDATA end delimiters only in ordinary text", () => {
    safeFailure(parsers.xmlParser().parse, "<root>secret]]>text</root>");
    expect(parsers.xmlParser().parse("<root>]]&gt;</root>")).toEqual({ root: "]]>" });
    expect(parsers.xmlParser().parse("<root><![CDATA[]]>ok</root>")).toEqual({ root: "ok" });
  });
  it.each(["\r\n", "\r"])("normalizes literal XML line endings %j in text and CDATA", (newline) => {
    expect(parsers.xmlParser().parse(`<root>a${newline}b</root>`)).toEqual({ root: "a\nb" });
    expect(parsers.xmlParser().parse(`<root><![CDATA[a${newline}b]]></root>`)).toEqual({ root: "a\nb" });
  });
  it("normalizes before entity decoding and preserves referenced CR", () => {
    expect(parsers.xmlParser().parse("<root>a\r\nb\rc&#13;d&#xD;e<![CDATA[f\r\ng\rh&#13;]]></root>"))
      .toEqual({ root: "a\nb\nc\rd\ref\ng\nh&#13;" });
  });
  it("reports original input length after XML line-ending normalization", () => {
    safeFailure(parsers.xmlParser().parse, "<root>private\r\ntext\r&unknown;</root>");
  });
  it("handles dangerous tag names without prototype pollution", () => {
    const result = parsers.xmlParser().parse("<__proto__><constructor><prototype>safe</prototype></constructor><toString>text</toString></__proto__>");
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, "__proto__")).toBe(true);
    expect(JSON.stringify(result)).toBe('{"__proto__":[{"constructor":[{"prototype":"safe"}]},{"toString":"text"}]}');
    expect(Object.hasOwn(Object.prototype, "safe")).toBe(false);
  });
  it.each(["", "secret-no-root", "<root>", "<root><child></root>", "<root>&unknown;</root>", "<root>&#x110000;</root>", "<root>&#0;</root>", "<root>&#xD800;</root>", '<!DOCTYPE root SYSTEM "file:///secret"><root/>', '<!DOCTYPE root [<!ENTITY x "secret">]><root>&x;</root>'])("safely rejects malformed or unsafe XML %j", (text) => {
    safeFailure(parsers.xmlParser().parse, text);
  });
  it("uses tags only as snapshotted format guidance, not a filter", () => {
    const tags = ["root", "item"];
    const parser = parsers.xmlParser({ tags });
    tags.push("changed");
    expect(parser.formatInstructions()).toMatch(/XML/);
    expect(parser.formatInstructions()).toContain("root");
    expect(parser.formatInstructions()).toContain("item");
    expect(parser.formatInstructions()).not.toContain("changed");
    expect(parser.parse("<other>ok</other>")).toEqual({ other: "ok" });
  });
  it("reads a self-deleting own tags getter once without exposing the prototype", () => {
    let reads = 0;
    const tags = ["root", "item"];
    const options = Object.create({ get tags() { throw new Error("prototype read"); } }) as { tags?: string[] };
    Object.defineProperty(options, "tags", {
      configurable: true,
      get() { reads += 1; delete options.tags; return tags; }
    });
    const parser = parsers.xmlParser(options);
    tags.push("changed");
    expect(parser.formatInstructions()).toContain('["root","item"]');
    expect(parser.formatInstructions()).not.toContain("changed");
    expect(parser.parse("<other>ok</other>")).toEqual({ other: "ok" });
    expect(reads).toBe(1);
  });
  it("ignores inherited tag options without reading getters", () => {
    const options = Object.create({ get tags() { throw new Error("prototype read"); } }) as { tags?: string[] };
    expect(parsers.xmlParser(options).parse("<root/>")).toEqual({ root: "" });
  });
});

describe("OutputParserError", () => {
  it("retains only original UTF-16 length and safe metadata, never offending text", () => {
    const text = "```\nprivate-東京-🙂\n```";
    const error = new parsers.OutputParserError(text);
    expect(error.name).toBe("OutputParserError");
    expect(error.message).toBe("Failed to parse output.");
    expect(error.inputLength).toBe(text.length);
    expect(JSON.stringify(error)).not.toContain("private");
    expect(error.stack).not.toContain("private");
  });
});
