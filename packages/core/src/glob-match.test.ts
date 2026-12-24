import { describe, expect, it } from "vitest";
import { matchGlob } from "./glob-match.js";

describe("matchGlob (RSI-built glob file-pattern matcher)", () => {
  it("`*` matches a run of chars but stops at `/`, preserving order", () => {
    expect(matchGlob("*.ts", ["a.ts", "b.js", "c.ts"])).toEqual(["a.ts", "c.ts"]);
    expect(matchGlob("src/*.ts", ["src/a.ts", "src/x/b.ts"])).toEqual(["src/a.ts"]);
  });

  it("`**` crosses `/` including zero segments", () => {
    expect(matchGlob("src/**/c.ts", ["src/c.ts", "src/x/c.ts", "src/x/y/c.ts"])).toEqual([
      "src/c.ts",
      "src/x/c.ts",
      "src/x/y/c.ts",
    ]);
  });

  it("`?` matches exactly one non-`/` char", () => {
    expect(matchGlob("a?.ts", ["ab.ts", "abc.ts", "a.ts"])).toEqual(["ab.ts"]);
  });

  it("character classes `[oa]` and ranges `[0-9]`", () => {
    expect(matchGlob("f[oa]o.txt", ["foo.txt", "fao.txt", "fxo.txt"])).toEqual(["foo.txt", "fao.txt"]);
    expect(matchGlob("img[0-9].png", ["img3.png", "imgx.png"])).toEqual(["img3.png"]);
  });

  it("brace alternation `{js,ts}`", () => {
    expect(matchGlob("*.{js,ts}", ["a.js", "b.ts", "c.py"])).toEqual(["a.js", "b.ts"]);
  });

  it("literals are anchored and `.` is literal, not regex-any", () => {
    expect(matchGlob("exact.md", ["exact.md", "other.md", "exact.md.bak"])).toEqual(["exact.md"]);
    expect(matchGlob("a.b", ["a.b", "axb"])).toEqual(["a.b"]);
  });

  it("is fail-soft on empty / odd input, never throws", () => {
    expect(matchGlob("*.ts", [])).toEqual([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(matchGlob("*.ts", null as any)).toEqual([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(matchGlob(null as any, ["a.ts"])).toEqual([]);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(matchGlob("*.ts", ["a.ts", 5 as any, "b.ts"])).toEqual(["a.ts", "b.ts"]);
  });

  it("expands nested brace alternations", () => {
    expect(matchGlob("src/{a,{b,c}}.ts", ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"])).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ]);
    expect(matchGlob("{a,{b,c}}", ["a", "b", "c", "d"])).toEqual(["a", "b", "c"]);
    expect(matchGlob("{a,{b,{c,d}}}", ["a", "b", "c", "d", "e"])).toEqual(["a", "b", "c", "d"]);
  });

  it("fails soft to [] when brace expansion exceeds the pattern cap", () => {
    const started = Date.now();
    expect(matchGlob("{a,b}".repeat(25), ["a".repeat(25), "b".repeat(25)])).toEqual([]);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("matches repeated `**/` against a non-matching deep path without catastrophic backtracking", () => {
    const started = Date.now();
    expect(matchGlob("**/**/**/**/**/**/**/**/x", ["a/".repeat(25) + "y"])).toEqual([]);
    expect(Date.now() - started).toBeLessThan(100);
  });
});
