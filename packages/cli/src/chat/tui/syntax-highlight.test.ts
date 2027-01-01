import { describe, expect, it } from "vitest";
import { guessLanguage, highlightLines, languageOfFile, type LanguageId, type SyntaxKind, type SyntaxToken } from "./syntax-highlight.js";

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
    const [s] = highlightLines(['if test -f x; then exit 1; fi'], "shell");
    expect(kindOf(s!, "if")).toBe("keyword");
  });

  it("knows the program that a shell runs, and no word behind it", () => {
    const [a, b, c] = highlightLines(['$ docker-compose up -d', 'FOO=1 && cat a.txt | grep -n test', 'curl localhost:4000'], "shell");
    expect(kindOf(a!, "docker-compose")).toBe("function");
    expect(a!.some((t) => t.text.includes("up") && t.kind !== "plain")).toBe(false);
    expect(kindOf(b!, "cat")).toBe("function");
    expect(kindOf(b!, "grep")).toBe("function");
    expect(c!.filter((t) => t.kind !== "plain").map((t) => t.text)).toEqual(["curl"]);
  });

  it("tells the names of a document from its values", () => {
    const [line] = highlightLines(['{ "name": "shop", "count": 3 }'], "json");
    expect(kindOf(line!, '"name"')).toBe("type");
    expect(kindOf(line!, '"shop"')).toBe("string");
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

describe("Object.prototype safety in language lookup", () => {
  it("ignores Object.prototype keys in guessLanguage, languageOfFile, and highlightLines", () => {
    for (const key of ["__proto__", "constructor", "toString", "valueOf"]) {
      expect(guessLanguage(key)).toBe("generic");
      expect(languageOfFile(`file.${key}`)).toBeUndefined();
      expect(highlightLines(["const x = 1;"], guessLanguage(key))).toHaveLength(1);
    }
  });
});

describe("expanded offline zero-dep scanners (yaml, toml, sql, dockerfile, enhanced bash)", () => {
  it("recognizes language aliases and Dockerfile file names", () => {
    expect(guessLanguage("yaml")).toBe("yaml");
    expect(guessLanguage("yml")).toBe("yaml");
    expect(guessLanguage("toml")).toBe("toml");
    expect(guessLanguage("sql")).toBe("sql");
    expect(guessLanguage("postgres")).toBe("sql");
    expect(guessLanguage("dockerfile")).toBe("dockerfile");
    expect(languageOfFile("Dockerfile")).toBe("dockerfile");
    expect(languageOfFile("deploy/Dockerfile.prod")).toBe("dockerfile");
    expect(languageOfFile("config.yaml")).toBe("yaml");
    expect(languageOfFile("Cargo.toml")).toBe("toml");
    expect(languageOfFile("schema.sql")).toBe("sql");
  });

  it("highlights YAML keys, booleans, numbers, anchors, and comments losslessly", () => {
    const lines = ["service: &base", "  enabled: true", "  port: 8080 # default", "  ref: *base"];
    const out = highlightLines(lines, "yaml");
    expect(out.map((l) => l.map((t) => t.text).join(""))).toEqual(lines);
    expect(out[0]!.some((t) => t.text === "service" && t.kind === "type")).toBe(true);
    expect(out[0]!.some((t) => t.text === "&base" && t.kind === "builtin")).toBe(true);
    expect(out[1]!.some((t) => t.text === "true" && t.kind === "keyword")).toBe(true);
    expect(out[2]!.some((t) => t.text === "8080" && t.kind === "number")).toBe(true);
    expect(out[2]!.some((t) => t.text === "# default" && t.kind === "comment")).toBe(true);
  });

  it("highlights TOML section headers, bare keys, strings, and booleans losslessly", () => {
    const lines = ["[package]", 'name = "omega"', "edition = 2024", "publish = false"];
    const out = highlightLines(lines, "toml");
    expect(out.map((l) => l.map((t) => t.text).join(""))).toEqual(lines);
    expect(out[0]!.some((t) => t.text === "[package]" && t.kind === "keyword")).toBe(true);
    expect(out[1]!.some((t) => t.text === "name" && t.kind === "type")).toBe(true);
    expect(out[1]!.some((t) => t.text === '"omega"' && t.kind === "string")).toBe(true);
    expect(out[3]!.some((t) => t.text === "false" && t.kind === "keyword")).toBe(true);
  });

  it("highlights SQL keywords case-insensitively with types, builtins, and comments", () => {
    const lines = ["-- top users", "SELECT id, COUNT(*) FROM users WHERE active = TRUE LIMIT 10;"];
    const out = highlightLines(lines, "sql");
    expect(out.map((l) => l.map((t) => t.text).join(""))).toEqual(lines);
    expect(out[0]!.some((t) => t.kind === "comment")).toBe(true);
    expect(out[1]!.some((t) => t.text === "SELECT" && t.kind === "keyword")).toBe(true);
    expect(out[1]!.some((t) => t.text === "COUNT" && t.kind === "builtin")).toBe(true);
    expect(out[1]!.some((t) => t.text === "10" && t.kind === "number")).toBe(true);
  });

  it("highlights Dockerfile instructions, flags, and env vars, and Bash flags/pipes/env", () => {
    const docker = ["FROM node:22-slim AS build", "COPY --from=build $APP_DIR /app"];
    const dOut = highlightLines(docker, "dockerfile");
    expect(dOut.map((l) => l.map((t) => t.text).join(""))).toEqual(docker);
    expect(dOut[0]!.some((t) => t.text === "FROM" && t.kind === "keyword")).toBe(true);
    expect(dOut[1]!.some((t) => t.text === "--from" && t.kind === "type")).toBe(true);
    expect(dOut[1]!.some((t) => t.text === "$APP_DIR" && t.kind === "builtin")).toBe(true);

    const bash = ['curl -fsSL "$API_URL" | jq --raw-output .status && echo ${HOME}'];
    const bOut = highlightLines(bash, "shell");
    expect(bOut.map((l) => l.map((t) => t.text).join(""))).toEqual(bash);
    expect(bOut[0]!.some((t) => t.text === "curl" && t.kind === "function")).toBe(true);
    expect(bOut[0]!.some((t) => t.text === "-fsSL" && t.kind === "type")).toBe(true);
    expect(bOut[0]!.some((t) => t.text === "|" && t.kind === "keyword")).toBe(true);
    expect(bOut[0]!.some((t) => t.text === "&&" && t.kind === "keyword")).toBe(true);
    expect(bOut[0]!.some((t) => t.text === "${HOME}" && t.kind === "builtin")).toBe(true);
  });
});
