import { describe, expect, it } from "vitest";
import {
  parseInline,
  paintedInlineText,
  encodeInline,
  type InlineSpan,
} from "./inline-markdown.js";

/** Compact view of spans: style letters (b/i/s/c/l) then the text. */
function view(text: string): string[] {
  return parseInline(text).map((s) => {
    const flags = `${s.bold ? "b" : ""}${s.italic ? "i" : ""}${s.strike ? "s" : ""}${s.code ? "c" : ""}${s.link ? "l" : ""}`;
    return flags.length > 0 ? `${flags}:${s.text}` : s.text;
  });
}

describe("parseInline emphasis", () => {
  it("keeps space-surrounded asterisks literal (2 * 3 * 4)", () => {
    expect(view("And 2 * 3 * 4 alone.")).toEqual(["And 2 * 3 * 4 alone."]);
    expect(view("a * b")).toEqual(["a * b"]);
  });

  it("follows CommonMark for unspaced 2*3*4 (the 3 is italic)", () => {
    expect(view("2*3*4")).toEqual(["2", "i:3", "4"]);
  });

  it("renders ***both*** as bold italic with no stray asterisks", () => {
    expect(view("Plain ***both*** end.")).toEqual(["Plain ", "bi:both", " end."]);
  });

  it("nests italic inside bold", () => {
    expect(view("**a *b* c**")).toEqual(["b:a ", "bi:b", "b: c"]);
  });

  it("keeps unclosed delimiters literal", () => {
    expect(view("*a")).toEqual(["*a"]);
    expect(view("**a*")).toEqual(["*", "i:a"]);
  });

  it("renders underscore emphasis but not intraword underscores", () => {
    expect(view("__dbl__ and _sgl_")).toEqual(["b:dbl", " and ", "i:sgl"]);
    expect(view("snake_case_name and a_b_c")).toEqual(["snake_case_name and a_b_c"]);
  });

  it("renders ~~strike~~ and leaves a single ~ literal", () => {
    expect(view("~~strike~~")).toEqual(["s:strike"]);
    expect(view("~5 min in ~/path")).toEqual(["~5 min in ~/path"]);
  });
});

describe("parseInline escapes and code", () => {
  it("drops the backslash before escaped punctuation", () => {
    expect(view("\\*escaped\\*")).toEqual(["*escaped*"]);
  });

  it("keeps backslashes that do not escape punctuation", () => {
    expect(view("C:\\path\\to")).toEqual(["C:\\path\\to"]);
  });

  it("supports double-backtick spans holding a backtick", () => {
    expect(view("`` a`b ``")).toEqual(["c:a`b"]);
  });

  it("keeps code span content verbatim and an unclosed run literal", () => {
    expect(view("`*x* \\*`")).toEqual(["c:*x* \\*"]);
    expect(view("``a`")).toEqual(["``a`"]);
  });

  it("parses inline links", () => {
    const spans: InlineSpan[] = parseInline("see [docs](https://x.test) now");
    expect(spans[1]).toMatchObject({ text: "docs", link: { url: "https://x.test" } });
    expect(paintedInlineText("see [docs](https://x.test) now")).toBe(
      "see docs (https://x.test) now",
    );
  });

  it("leaves bracket text that is not a link literal", () => {
    expect(view("arr[0][1] and [ ] and [1]")).toEqual(["arr[0][1] and [ ] and [1]"]);
  });
});

describe("encodeInline", () => {
  it("round-trips styled spans to source that parses back the same", () => {
    for (const src of [
      "Plain ***both*** end.",
      "**a *b* c**",
      "~~gone~~ 2 * 3",
      "`` a`b `` x",
      "\\*lit\\* and _i_",
    ]) {
      const spans = parseInline(src);
      expect(parseInline(encodeInline(spans))).toEqual(spans);
    }
  });
});
