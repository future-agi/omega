import { describe, expect, it } from "vitest";
import { guessLanguage, highlightLines, type LanguageId, type SyntaxKind, type SyntaxToken } from "./syntax-highlight.js";

/** Reconstruct each line's visible text from its spans (the losslessness contract). */
const flatten = (out: readonly SyntaxToken[][]): string[] => out.map((toks) => toks.map((t) => t.text).join(""));

/** The kind assigned to the first span whose text equals `text` (undefined when absent). */
const kindOf = (toks: readonly SyntaxToken[], text: string): SyntaxKind | undefined =>
  toks.find((t) => t.text === text)?.kind;

const ALL_LANGS: LanguageId[] = ["typescript", "javascript", "python", "go", "rust", "shell", "json", "clike", "diff", "generic"];

describe("guessLanguage", () => {
  it("maps common fence-tag aliases to canonical ids", () => {
    expect(guessLanguage("ts")).toBe("typescript");
    expect(guessLanguage("TSX")).toBe("typescript");
    expect(guessLanguage("js")).toBe("javascript");
    expect(guessLanguage("py")).toBe("python");
    expect(guessLanguage("python3")).toBe("python");
    expect(guessLanguage("golang")).toBe("go");
    expect(guessLanguage("rs")).toBe("rust");
    expect(guessLanguage("bash")).toBe("shell");
    expect(guessLanguage("zsh")).toBe("shell");
    expect(guessLanguage("jsonc")).toBe("json");
    expect(guessLanguage("cpp")).toBe("clike");
    expect(guessLanguage("java")).toBe("clike");
    expect(guessLanguage("diff")).toBe("diff");
    expect(guessLanguage("patch")).toBe("diff");
  });

  it("only reads the first token of the info string and ignores case/dots", () => {
    expect(guessLanguage("ts title=\"x\"")).toBe("typescript");
    expect(guessLanguage("  Python , highlight ")).toBe("python");
    expect(guessLanguage(".rs")).toBe("rust");
  });

  it("falls back to generic for empty or unknown tags", () => {
    expect(guessLanguage("")).toBe("generic");
    expect(guessLanguage("   ")).toBe("generic");
    expect(guessLanguage("brainfuck")).toBe("generic");
  });
});

describe("highlightLines — invariants", () => {
  it("is lossless and preserves line count across every language", () => {
    const body = [
      'const x = "hi"; // c',
      "def f(a): return a + 1",
      "\tprint('multi word  spaced')",
      "",
      "value == 42 && other || z"
    ];
    for (const lang of ALL_LANGS) {
      const out = highlightLines(body, lang);
      expect(out.length).toBe(body.length);
      expect(flatten(out)).toEqual(body);
    }
  });

  it("returns an empty span array for a blank line (renderer shows a space)", () => {
    const out = highlightLines(["", "x"], "javascript");
    expect(out[0]).toEqual([]);
    expect(out[1]!.map((t) => t.text).join("")).toBe("x");
  });

  it("handles an empty body", () => {
    expect(highlightLines([], "python")).toEqual([[]]);
    expect(highlightLines([""], "python")).toEqual([[]]);
  });
});

describe("highlightLines — token classification", () => {
  it("tints keywords, strings, numbers and line comments (typescript)", () => {
    const [toks] = highlightLines(['const n = 42 // note'], "typescript");
    expect(kindOf(toks!, "const")).toBe("keyword");
    expect(kindOf(toks!, "42")).toBe("number");
    expect(kindOf(toks!, "// note")).toBe("comment");
  });

  it("tints string literals as one span including the quotes", () => {
    const [toks] = highlightLines(['let s = "a b c"'], "javascript");
    expect(kindOf(toks!, '"a b c"')).toBe("string");
  });

  it("marks a call name as function and a known builtin as builtin", () => {
    const [toks] = highlightLines(['console.log(compute(1))'], "javascript");
    expect(kindOf(toks!, "console")).toBe("builtin");
    expect(kindOf(toks!, "compute")).toBe("function");
  });

  it("marks Capitalized identifiers and known primitive names as types", () => {
    const [toks] = highlightLines(["let user: string = new Account()"], "typescript");
    expect(kindOf(toks!, "string")).toBe("type");
    expect(kindOf(toks!, "Account")).toBe("type");
  });

  it("does not treat ALL_CAPS constants as types", () => {
    const [toks] = highlightLines(["const MAX = 10"], "typescript");
    expect(kindOf(toks!, "MAX")).toBe("plain");
  });

  it("tints python builtins, keywords, and self", () => {
    const [toks] = highlightLines(["def run(self): return len(self.items)"], "python");
    expect(kindOf(toks!, "def")).toBe("keyword");
    expect(kindOf(toks!, "self")).toBe("builtin");
    expect(kindOf(toks!, "len")).toBe("builtin");
    expect(kindOf(toks!, "run")).toBe("function");
  });

  it("recognizes go types and shell builtins", () => {
    const [g] = highlightLines(["var count int = 0"], "go");
    expect(kindOf(g!, "int")).toBe("type");
    const [s] = highlightLines(['echo "hello"'], "shell");
    expect(kindOf(s!, "echo")).toBe("builtin");
  });

  it("hash starts a comment in shell but not in javascript", () => {
    const [sh] = highlightLines(["# a shell comment"], "shell");
    expect(kindOf(sh!, "# a shell comment")).toBe("comment");
    const [js] = highlightLines(["a # b"], "javascript");
    expect(js!.some((t) => t.kind === "comment")).toBe(false);
  });
});

describe("highlightLines — multi-line spans", () => {
  it("carries a block comment across lines (both rows are comment)", () => {
    const body = ["before /* start", "middle", "end */ after"];
    const out = highlightLines(body, "typescript");
    expect(flatten(out)).toEqual(body); // lossless
    expect(kindOf(out[0]!, "/* start")).toBe("comment");
    expect(out[1]![0]!.kind).toBe("comment"); // whole middle line is inside the comment
    expect(kindOf(out[2]!, "end */")).toBe("comment");
    expect(kindOf(out[2]!, "after")).toBe("plain"); // text past the closing */ is back to plain
  });

  it("carries a template literal across lines (javascript)", () => {
    const body = ["const t = `line one", "line two`", "done"];
    const out = highlightLines(body, "javascript");
    expect(flatten(out)).toEqual(body);
    expect(out[0]!.some((t) => t.kind === "string")).toBe(true);
    expect(out[1]!.some((t) => t.kind === "string")).toBe(true);
    expect(kindOf(out[2]!, "done")).toBe("plain");
  });

  it("carries a python triple-quoted string across lines", () => {
    const body = ['x = """doc', "still doc", 'end"""'];
    const out = highlightLines(body, "python");
    expect(flatten(out)).toEqual(body);
    expect(out[1]![0]!.kind).toBe("string");
  });

  it("does not let a single-quoted string run past its line", () => {
    const body = ['a = "unterminated', "next line"];
    const out = highlightLines(body, "javascript");
    expect(flatten(out)).toEqual(body);
    // The second line is not swallowed by the string.
    expect(out[1]!.every((t) => t.kind !== "string")).toBe(true);
  });
});

describe("highlightLines — diff", () => {
  it("tints +/- and hunk/meta lines", () => {
    const body = [
      "diff --git a/x b/x",
      "@@ -1,2 +1,2 @@",
      "-old line",
      "+new line",
      " context"
    ];
    const out = highlightLines(body, "diff");
    expect(flatten(out)).toEqual(body);
    expect(out[0]![0]!.kind).toBe("diffMeta");
    expect(out[1]![0]!.kind).toBe("diffMeta");
    expect(out[2]![0]!.kind).toBe("diffDel");
    expect(out[3]![0]!.kind).toBe("diffAdd");
    expect(out[4]![0]!.kind).toBe("plain");
  });

  it("does not mistake +++/--- headers for add/del lines", () => {
    const out = highlightLines(["+++ b/file", "--- a/file"], "diff");
    expect(out[0]![0]!.kind).toBe("diffMeta");
    expect(out[1]![0]!.kind).toBe("diffMeta");
  });
});
