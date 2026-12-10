import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { compileSafeSearchRegex, UnsafeSearchRegexError } from "./search-regex.js";

// A native RegExp built from the WHOLE query is the backtracking engine AG-056 refuses. The bounded evaluator compiles
// only single-code-unit atoms, sticky, and matches by walking line positions; record what compile builds, and refuse any
// RegExp construction while matching, so a regression fails deterministically before it could run unbounded.
const ATOM_SOURCE = /^(?:\\(?:x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|c[A-Za-z]|[\s\S])|\[(?:\\[\s\S]|[^\]\\])*\]|[^\\[\]()|*+?{}])$/;
function withRegExpConstructor<T>(onConstruct: (source: string, flags: string) => void, run: () => T): T {
  const Native = globalThis.RegExp;
  const Recording = function (pattern: string | RegExp, flags?: string) {
    onConstruct(pattern instanceof Native ? pattern.source : String(pattern), flags ?? "");
    return new Native(pattern, flags);
  } as unknown as RegExpConstructor;
  Object.setPrototypeOf(Recording, Native);
  Object.defineProperty(Recording, "prototype", { value: Native.prototype });
  globalThis.RegExp = Recording;
  try { return run(); } finally { globalThis.RegExp = Native; }
}

const shapes = [
  { shape: "literal run", query: `${"a".repeat(499)}b` },
  { shape: "one unbounded literal", query: "a*b" },
  { shape: "one unbounded dot", query: ".*b" },
  { shape: "one unbounded class", query: "[a-z]*0" },
  { shape: "one unbounded escape", query: String.raw`\w*x` },
  { shape: "one unbounded plus", query: "a+b" },
  { shape: "one unbounded brace", query: "a{32,}b" },
  { shape: "bounded range", query: "a{0,32}b" },
  { shape: "bounded exact", query: "a{32}b" },
  { shape: "adjacent bounded ranges", query: `${"a{0,32}".repeat(60)}b` },
  { shape: "adjacent optionals", query: `${"a?".repeat(249)}b` },
  { shape: "unquantified alternatives", query: `${"(a|a)".repeat(99)}b` },
  { shape: "unbounded plus bounded", query: `a*${"a?".repeat(248)}b` }
];

describe("bounded search regex evaluation", () => {
  it.each(shapes.flatMap((shape) => [true, false].map((caseSensitive) => ({ ...shape, caseSensitive }))))(
    "$shape caseSensitive=$caseSensitive rejects a worst-case 4096-character line through bounded single-atom evaluation",
    ({ query, shape, caseSensitive }) => {
      const line = (caseSensitive ? "a" : "A").repeat(4096);
      const started = performance.now();
      const built: { source: string; flags: string }[] = [];
      const regex = withRegExpConstructor((source, flags) => { built.push({ source, flags }); }, () => compileSafeSearchRegex(query, caseSensitive));
      // Deterministic: compile built only sticky single-code-unit atoms, never the query as one native RegExp.
      expect(built.length).toBeGreaterThan(0);
      for (const { source, flags } of built) {
        expect(source, JSON.stringify({ shape, source })).toMatch(ATOM_SOURCE);
        expect(flags).toContain("y");
      }
      expect(built.map(({ source }) => source)).not.toContain(query);
      // Matching builds no RegExp at all (a throwing constructor stops a regression before it can run).
      const matched = withRegExpConstructor(() => { throw new Error("search regex built a RegExp while matching"); }, () => regex.test(line));
      const elapsedMs = performance.now() - started;
      expect(matched).toBe(false);
      console.info(JSON.stringify({ fixture: "search-regex-worst-case", shape, caseSensitive, lineLength: line.length,
        atoms: built.length, elapsedMs, platform: process.platform, node: process.version }));
      // A generous ceiling only, far above the honest cost on a loaded shared sandbox: the catastrophic class this
      // guards against takes seconds to minutes, and the deterministic checks above carry the proof.
      expect(elapsedMs).toBeLessThan(2_000);
    }
  );

  it.each(["a*a*b", String.raw`\w*\w*x`, "(a+)+$", "(a|a)*$", "(.*a){20}", "a*b*c*", "a*|b*", "(a)?"])(
    "refuses %s rather than ever evaluating it", (query) => {
      expect(() => compileSafeSearchRegex(query)).toThrow(UnsafeSearchRegexError);
    }
  );

  it("matches native boolean semantics for the admitted grammar on exhaustive small lines", () => {
    const queries = [
      "a", "abc", "a?b", "a*b", "a+b", "a*?b", "a{0,2}b{1,2}", "a{2,}b", "a{0}",
      "(a|b)c", "(?:a|)b", "a(b|c)?", // quantified groups are tested as refusals below
      "^a", "a$", "^$", String.raw`\ba\b`, String.raw`\Ba\B`, ".", ".*c",
      "[ab]", "[^a]", "[]", "[^]", "[a-c]{0,2}", String.raw`[\b\t]`, String.raw`\d?\w`,
      String.raw`\s`, String.raw`\S`, String.raw`\W`, String.raw`\D`, String.raw`\x61`, String.raw`a`,
      String.raw`\cA`, String.raw`\+`, String.raw`[\]\-]`, "a|bc", "(a|(b|))c", "()", "a||b"
    ];
    const alphabet = ["a", "b", "c", "A", "0", "_", " ", "\n", "\r", "\t", "\b", " ", "\ud800", "\u0001", "]", "-"];
    const lines = ["", ...alphabet, ...alphabet.flatMap((a) => alphabet.map((b) => a + b)), "abc", "aab", "baab", "a\nb", "a\r\n", "😀"];
    for (const caseSensitive of [true, false]) for (const query of queries) {
      if (query === "a(b|c)?") { expect(() => compileSafeSearchRegex(query)).toThrow(UnsafeSearchRegexError); continue; }
      const safe = compileSafeSearchRegex(query, caseSensitive), native = new RegExp(query, caseSensitive ? "" : "i");
      for (const line of lines) expect(safe.test(line), JSON.stringify({ query, line, caseSensitive })).toBe(native.test(line));
    }
  });

  it("enforces caps even when called without the tool schema", () => {
    expect(() => compileSafeSearchRegex("a".repeat(501))).toThrow(UnsafeSearchRegexError);
    expect(() => compileSafeSearchRegex("a").test("a".repeat(4097))).toThrow(RangeError);
    expect(compileSafeSearchRegex("^a{0}$").test("")).toBe(true);
  });

  it.each(["[", "(", ")", "a{2,1}", "a**", "\\", "[z-a]"])("rejects invalid syntax %s", (query) => {
    expect(() => compileSafeSearchRegex(query)).toThrow("Invalid regular expression");
  });

  it.each([String.raw`\1`, String.raw`\0`, String.raw`\141`, String.raw`\k<name>`, String.raw`\p{Letter}`,
    String.raw`\u{61}`, String.raw`\a`, String.raw`[\1]`, "(?=a)", "(?<=a)", "(?<name>a)", "a{0,33}", "a{33,}"])(
    "fails closed on unsupported syntax %s", (query) => {
      expect(() => compileSafeSearchRegex(query)).toThrow(UnsafeSearchRegexError);
    }
  );
});
