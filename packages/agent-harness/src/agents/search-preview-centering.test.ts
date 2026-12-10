import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JsonObject, ToolExecutionContext } from "@omega/core";
import { workspaceSearchTool, type WorkspaceRetrievalOptions } from "./search.js";
import { createAgentWorkspace } from "./workspace.js";
import { compileSafeSearchRegex } from "./search-regex.js";

// Execute only in the cloud proof run, against the real workspace/tool seam.
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(text: string, options: WorkspaceRetrievalOptions = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-search-preview-")));
  roots.push(root);
  await writeFile(path.join(root, "a.txt"), text);
  const controller = new AbortController();
  const sandbox = createAgentWorkspace(root, controller.signal, [], options);
  const context = { sandbox, signal: controller.signal } as ToolExecutionContext;
  const tool = workspaceSearchTool(options);
  return { sandbox, execute: async (input: JsonObject) => await tool.execute(input, context) as JsonObject };
}

type Preview = {
  offset: number; end: number; matchStart: number; matchEnd: number;
  clippedBefore: boolean; clippedAfter: boolean; matchClipped: boolean; unit: "utf16";
};
type SearchHit = { path: string; line: number; text: string; context?: string[]; preview?: Preview };
function hits(result: JsonObject): SearchHit[] {
  expect(Array.isArray(result.results)).toBe(true);
  const found = result.results as unknown as SearchHit[];
  for (const hit of found) expect(hit.text.length).toBeLessThanOrEqual(500);
  const primaryChars = found.reduce((sum, hit) => sum + hit.text.length, 0);
  expect(primaryChars).toBeLessThanOrEqual(12_000);
  expect(found.reduce((sum, hit) => sum + hit.text.length
    + (hit.context ?? []).reduce((size, line) => size + line.length, 0), 0)).toBeLessThanOrEqual(12_000);
  return found;
}
function expectPreview(hit: SearchHit, source: string, matchStart: number, matchEnd: number, budget = 500) {
  expect(hit.preview).toBeDefined();
  const preview = hit.preview!;
  expect(preview.unit).toBe("utf16");
  for (const value of [preview.offset, preview.end, preview.matchStart, preview.matchEnd]) {
    expect(Number.isSafeInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(0);
    expect(value).toBeLessThanOrEqual(source.length);
  }
  expect(preview.offset).toBeLessThanOrEqual(preview.end);
  expect(preview.matchStart).toBe(matchStart);
  expect(preview.matchEnd).toBe(matchEnd);
  expect(source.slice(preview.offset, preview.end)).toBe(hit.text);
  expect(hit.text.length).toBeLessThanOrEqual(Math.min(500, budget));
  expect(preview.clippedBefore).toBe(preview.offset > 0);
  expect(preview.clippedAfter).toBe(preview.end < source.length);
  expect(preview.clippedBefore || preview.clippedAfter).toBe(true);
  expect(preview.matchClipped).toBe(preview.offset > matchStart || preview.end < matchEnd);
  if (matchEnd - matchStart <= Math.min(500, budget)) {
    expect(preview.matchClipped).toBe(false);
    expect(hit.text).toContain(source.slice(matchStart, matchEnd));
  } else {
    expect(preview.matchClipped).toBe(true);
  }
  return preview;
}
function expectPairedSurrogates(text: string) {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++index);
      expect(next).toBeGreaterThanOrEqual(0xdc00);
      expect(next).toBeLessThanOrEqual(0xdfff);
    } else {
      expect(code < 0xdc00 || code > 0xdfff).toBe(true);
    }
  }
}

describe("search preview original-source contract", () => {
  it("R17-01 default literal retains a late match and exact CRLF line number", async () => {
    const prefix = "x".repeat(1100), query = "R17-LATE-LITERAL";
    const source = prefix + query + "y".repeat(700);
    const session = await fixture(`before\r\n\r\n${source}\r\nafter`);
    const result = await session.execute({ query });
    const found = hits(result);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ path: "a.txt", line: 3 });
    expect(found[0]!.text).toContain(query);
    expectPreview(found[0]!, source, prefix.length, prefix.length + query.length);
    expect(result).toMatchObject({ truncated: false, skipped: 0, filesScanned: 1 });
  });

  it("R17-02 v2 case-insensitive literal retains original spelling after column 1000", async () => {
    const prefix = "x".repeat(1120), spelling = "MiXeD.R17";
    const source = prefix + spelling + "y".repeat(650);
    const session = await fixture(source, { enabled: true });
    const result = await session.execute({ query: "mixed.r17", caseSensitive: false });
    const found = hits(result);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ path: "a.txt", line: 1 });
    expect(found[0]!.text).toContain(spelling);
    expectPreview(found[0]!, source, prefix.length, prefix.length + spelling.length);
    expect(result).toMatchObject({ status: "complete", truncated: false });
  });

  it("R17-03 v2 safe regex retains a late span without changing context prefixes", async () => {
    const prefix = "x".repeat(1150), spelling = "R17-204-END";
    const source = prefix + spelling + "y".repeat(600);
    const session = await fixture(`before\r\n${source}\r\nafter`, { enabled: true });
    const result = await session.execute({ query: "r17-[0-9]{3}-end", mode: "regex", caseSensitive: false, contextLines: 1 });
    const found = hits(result);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ path: "a.txt", line: 2 });
    expect(found[0]!.text).toContain(spelling);
    expectPreview(found[0]!, source, prefix.length, prefix.length + spelling.length);
    expect(found[0]!.context).toEqual(["before", source.slice(0, 500), "after"]);
  });

  it("R17-04 lowercase expansion before a match keeps original UTF-16 coordinates", async () => {
    const prefix = "İ".repeat(31) + "x".repeat(1100), spelling = "Needle-R17";
    const source = prefix + spelling + "y".repeat(700);
    const query = "needle-r17";
    expect(source.toLowerCase().indexOf(query)).toBe(prefix.length + 31);
    const session = await fixture(source, { enabled: true });
    const found = hits(await session.execute({ query, caseSensitive: false }));
    expect(found).toHaveLength(1);
    expect(found[0]!.text).toContain(spelling);
    expectPreview(found[0]!, source, prefix.length, prefix.length + spelling.length);
  });

  it("R17-05 both modes keep supplementary Unicode paired at preview boundaries", async () => {
    // Odd/even marker widths exercise boundaries without fixing window padding.
    for (const options of [{}, { enabled: true }] satisfies WorkspaceRetrievalOptions[]) {
      for (const query of ["R17-EDGE", "R17-EDGES"]) {
        const prefix = "x" + "\u{1f680}".repeat(600);
        const source = prefix + query + "\u{1f9ea}".repeat(600);
        const session = await fixture(source, options);
        const found = hits(await session.execute({ query }));
        expect(found).toHaveLength(1);
        expectPairedSurrogates(found[0]!.text);
        expectPreview(found[0]!, source, prefix.length, prefix.length + query.length);
      }
    }
  });

  it("R17-06 both modes truthfully mark a match clipped by one remaining text unit", async () => {
    const query = "R17-BUDGET";
    const full = query + "x".repeat(500 - query.length);
    const short = query + "x".repeat(499 - query.length);
    const prefix = "z".repeat(1100), last = prefix + query + "y".repeat(600);
    // Complete short hits consume exactly 11,999 units, independently of centering.
    const lines = [...Array.from({ length: 23 }, () => full), short, last];
    for (const options of [{}, { enabled: true }] satisfies WorkspaceRetrievalOptions[]) {
      const session = await fixture(lines.join("\n"), options);
      const found = hits(await session.execute({ query, maxResults: 100 }));
      expect(found).toHaveLength(25);
      expect(found.slice(0, 24)).toEqual(lines.slice(0, 24).map((text, index) => ({ path: "a.txt", line: index + 1, text })));
      expect(found.slice(0, 24).reduce((sum, hit) => sum + hit.text.length, 0)).toBe(11_999);
      expect(found[24]).toMatchObject({ path: "a.txt", line: 25 });
      expectPreview(found[24]!, last, prefix.length, prefix.length + query.length, 1);
      expect(found[24]!.text).not.toContain(query);
    }
  });

  it("R17-07 oversized safe-regex matches expose their full span but not a false full preview", async () => {
    const prefix = "x".repeat(1100), spelling = "R17-BEGIN:" + "a".repeat(700) + "END";
    const source = prefix + spelling + "y".repeat(600);
    const session = await fixture(source, { enabled: true });
    const found = hits(await session.execute({ query: "R17-BEGIN:a+END", mode: "regex" }));
    expect(found).toHaveLength(1);
    const preview = expectPreview(found[0]!, source, prefix.length, prefix.length + spelling.length);
    expect(preview.offset).toBeLessThan(preview.matchEnd);
    expect(preview.end).toBeGreaterThan(preview.matchStart);
    expect(found[0]!.text).not.toContain(spelling);
  });

  it("R17-08 control keeps short literal shapes and no-match semantics in both modes", async () => {
    for (const options of [{}, { enabled: true }] satisfies WorkspaceRetrievalOptions[]) {
      const session = await fixture("before\r\nNeedle .*\r\nneedle .*\r\né", options);
      expect(hits(await session.execute({ query: "Needle .*" }))).toEqual([{ path: "a.txt", line: 2, text: "Needle .*" }]);
      const absent = await session.execute({ query: "absent-r17" });
      expect(hits(absent)).toEqual([]);
      expect(absent).toMatchObject({ truncated: false, skipped: 0, filesScanned: 1 });
      expect(hits(await session.execute({ query: "NEEDLE" }))).toEqual([]);
      // Canonical normalization is deliberately not part of the matching contract.
      expect(hits(await session.execute({ query: "é" }))).toEqual([]);
    }
  });

  it("R17-09 control preserves exact short context objects and cursor pagination", async () => {
    const session = await fixture("before\r\nNeedle .*\r\nneedle .*\r\nafter", { enabled: true });
    const input = { query: "needle .*", caseSensitive: false, contextLines: 1 };
    const first = await session.execute({ ...input, maxResults: 1 });
    expect(hits(first)).toEqual([{ path: "a.txt", line: 2, text: "Needle .*", context: ["before", "Needle .*", "needle .*"] }]);
    expect(first).toMatchObject({ status: "partial", truncated: true });
    expect(typeof first.nextCursor).toBe("string");
    const rest = await session.execute({ ...input, cursor: first.nextCursor! });
    expect(hits(rest)).toEqual([{ path: "a.txt", line: 3, text: "needle .*", context: ["Needle .*", "needle .*", "after"] }]);
    expect(rest).toMatchObject({ status: "complete", truncated: false });
    expect(rest.nextCursor).toBeUndefined();
    await expect(session.execute({ ...input, cursor: first.nextCursor! })).rejects.toThrow("Invalid or expired cursor");
  });

  it("R17-10 control retains pre-I/O regex refusal and the regex-only long-line cap", async () => {
    const session = await fixture(`${"a".repeat(4097)}\na\ntail`, { enabled: true });
    const list = vi.spyOn(session.sandbox, "listEntriesBounded");
    const read = vi.spyOn(session.sandbox, "readFileBytes");
    for (const query of ["(a+)+$", "(?=a)a"]) {
      await expect(session.execute({ query, mode: "regex" })).rejects.toMatchObject({
        name: "UnsafeSearchRegexError", code: "UNSAFE_SEARCH_REGEX",
        message: "regex not in the safe subset; use literal or a simpler pattern"
      });
    }
    expect(list).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const regex = await session.execute({ query: "^a$", mode: "regex" });
    expect(hits(regex)).toEqual([{ path: "a.txt", line: 2, text: "a" }]);
    expect(regex).toMatchObject({ status: "partial", truncated: true });
    expect(regex.nextCursor).toBeUndefined();
    const literal = await session.execute({ query: "a" });
    expect(hits(literal).map((hit) => hit.line)).toEqual([1, 2, 3]);
    expect(literal).toMatchObject({ status: "complete", truncated: false });
  });
});

// Additive rank17 witness coverage; the original R17-01..10 block above is frozen.
describe("search preview bounded witness additions", () => {
  it("R17-11 selects leftmost-shortest witnesses independent of greediness and branch order", () => {
    const cases: Array<[string, string, { start: number; end: number } | undefined]> = [
      ["a+", "aaa", { start: 0, end: 1 }],
      ["a+?", "aaa", { start: 0, end: 1 }],
      ["a*", "aaa", { start: 0, end: 0 }],
      ["a?", "aaa", { start: 0, end: 0 }],
      ["a*b", "xaaab", { start: 1, end: 5 }],
      ["a{1,2}", "aaa", { start: 0, end: 1 }],
      ["a{0}b", "zab", { start: 2, end: 3 }],
      ["a{2,3}b", "aaaab", { start: 1, end: 5 }],
      ["a.*z|b", "abz", { start: 0, end: 3 }],
      ["b|a.*z", "abz", { start: 0, end: 3 }],
      ["ab|a", "ab", { start: 0, end: 1 }],
      ["a|ab", "ab", { start: 0, end: 1 }],
      ["(?:ab|a)c", "abc", { start: 0, end: 3 }],
      ["(?:ab|a)c", "ac", { start: 0, end: 2 }],
      ["(a|(b|))c", "xbc", { start: 1, end: 3 }],
      ["()", "xyz", { start: 0, end: 0 }],
      ["a||b", "xyz", { start: 0, end: 0 }],
      ["^$", "", { start: 0, end: 0 }],
      ["^$", "a", undefined],
      ["^a", "ba", undefined],
      ["a$", "ab", undefined],
      ["$", "abc", { start: 3, end: 3 }],
      [String.raw`\ba\b`, "ba a", { start: 3, end: 4 }],
      [String.raw`\Ba\B`, "bab", { start: 1, end: 2 }],
      ["^.", "😀", { start: 0, end: 1 }],
      [String.raw`\ude00`, "😀", { start: 1, end: 2 }],
      ["a*b", "aaaa", undefined]
    ];
    for (const [query, line, expected] of cases) {
      const regex = compileSafeSearchRegex(query);
      const { test, span } = regex; // Neither method requires a receiver or saved lastIndex.
      expect(span(line), JSON.stringify({ query, line })).toEqual(expected);
      expect(test(line)).toBe(expected !== undefined);
      expect(span(line)).toEqual(expected);
    }
    expect(compileSafeSearchRegex("a+b", false).span("xAAAb")).toEqual({ start: 1, end: 5 });
    expect(() => compileSafeSearchRegex("a").span("a".repeat(4097))).toThrow(RangeError);
    expect(compileSafeSearchRegex("$").span("x".repeat(4096))).toEqual({ start: 4096, end: 4096 });
  });

  it("R17-12 bounds provenance index work and initialization by query times line size", () => {
    const queries = ["a*b", `a*${"a?".repeat(8)}b`, `a{0,32}${"a?".repeat(8)}b`, `${"(a|a)".repeat(8)}b`];
    for (const query of queries) for (const length of [64, 512, 2048]) {
      const regex = compileSafeSearchRegex(query), line = "a".repeat(length);
      const Native = globalThis.Uint16Array;
      const bound = 32 * (query.length + 1) * (length + 1);
      let work = 0, reads = 0, writes = 0, arrays = 0;
      const charge = (amount: number) => {
        work += amount;
        if (work > bound) throw new Error(`provenance work exceeded ${bound} for ${query.length} by ${length}`);
      };
      // Every provenance/deque index is trapped, not merely native atom calls.
      // Account for allocation/fill too; reject other native array methods that
      // could hide scanning. In particular fill MUST return the proxy, not raw.
      globalThis.Uint16Array = new Proxy(Native, {
        construct(target, args) {
          if (args.length !== 1 || typeof args[0] !== "number") throw new Error("unaccounted array construction");
          const raw = Reflect.construct(target, args) as Uint16Array;
          arrays++;
          charge(raw.length);
          const proxy: Uint16Array = new Proxy(raw, {
            get(array, key) {
              charge(1);
              if (key === "fill") return (value: number, ...rest: unknown[]) => {
                if (rest.length) throw new Error("unaccounted partial fill");
                charge(array.length);
                array.fill(value);
                return proxy;
              };
              const value: unknown = Reflect.get(array, key, array);
              if (typeof value === "function") throw new Error(`unaccounted array method ${String(key)}`);
              if (key !== "length") reads++;
              return value;
            },
            set(array, key, value) {
              charge(1);
              writes++;
              return Reflect.set(array, key, value, array);
            }
          });
          return proxy;
        }
      });
      let actual: ReturnType<typeof regex.span>;
      try { actual = regex.span(line); }
      finally { globalThis.Uint16Array = Native; }
      expect(actual).toBeUndefined();
      expect(arrays).toBeGreaterThan(0);
      expect(reads).toBeGreaterThan(length);
      expect(writes).toBeGreaterThanOrEqual(length + 1);
      expect(work).toBeLessThanOrEqual(bound);
    }
  });

  it("R17-13 keeps whole-line Final_Sigma truth rather than independent-character casing", async () => {
    const prefix = "x".repeat(600), source = prefix + "ΟΣ" + " ".repeat(600);
    const session = await fixture(source, { enabled: true });
    const found = hits(await session.execute({ query: "ος", caseSensitive: false }));
    expect(found).toHaveLength(1);
    expectPreview(found[0]!, source, 600, 602);
    expect(found[0]!.text).toContain("ΟΣ");
    for (const query of ["οσ", "Σ"]) {
      expect(hits(await session.execute({ query, caseSensitive: false }))).toEqual([]);
    }
    const continuing = await fixture(prefix + "ΟΣΑ", { enabled: true });
    expect(hits(await continuing.execute({ query: "ΟΣ", caseSensitive: false }))).toEqual([]);
  });

  it("R17-14 maps matches within and across lowercase expansions to source coverage", async () => {
    const source = "x".repeat(600) + "İ" + "y".repeat(600);
    const session = await fixture(source, { enabled: true });
    const cases: Array<[string, number, number]> = [["i", 600, 601], ["̇", 600, 601],
      ["̇y", 600, 602], ["xİ", 599, 601]];
    for (const [query, start, end] of cases) {
      const found = hits(await session.execute({ query, caseSensitive: false }));
      expect(found).toHaveLength(1);
      expectPreview(found[0]!, source, start, end);
      expect(found[0]!.text).toContain("İ");
    }
  });

  it("R17-15 preserves equal-width UTF-16 displacement while displaying paired source characters", async () => {
    for (const options of [{}, { enabled: true }] satisfies WorkspaceRetrievalOptions[]) {
      const source = "x".repeat(600) + "😀" + "y".repeat(600);
      const session = await fixture(source, options);
      for (const [query, start, end] of [["\ud83d", 600, 601], ["\ude00", 601, 602]] as const) {
        const found = hits(await session.execute({ query, ...(options.enabled ? { caseSensitive: false } : {}) }));
        expect(found).toHaveLength(1);
        expectPreview(found[0]!, source, start, end);
        expectPairedSurrogates(found[0]!.text);
      }
    }
    // Deseret's scalar lowercase changes the low surrogate but not contribution width.
    const source = "x".repeat(600) + "\u{10400}" + "y".repeat(600);
    const session = await fixture(source, { enabled: true });
    const found = hits(await session.execute({ query: "\udc28", caseSensitive: false }));
    expect(found).toHaveLength(1);
    expectPreview(found[0]!, source, 601, 602);
    expect(found[0]!.text).toContain("\u{10400}");
    expectPairedSurrogates(found[0]!.text);
  });

  it("R17-16 retains empty and half-surrogate regex witnesses on clipped original lines", async () => {
    const source = "😀" + "x".repeat(600), session = await fixture(source, { enabled: true });
    const cases: Array<[string, number, number]> = [["$", 602, 602], ["^", 0, 0], ["()", 0, 0],
      ["a{0}", 0, 0], ["^.", 0, 1], [String.raw`\ude00`, 1, 2]];
    for (const [query, start, end] of cases) {
      const result = await session.execute({ query, mode: "regex" });
      const found = hits(result);
      expect(found).toHaveLength(1);
      expectPreview(found[0]!, source, start, end);
      expectPairedSurrogates(found[0]!.text);
      expect(result).toMatchObject({ status: "complete", truncated: false });
    }
    const empty = await fixture("", { enabled: true });
    expect(hits(await empty.execute({ query: "^$", mode: "regex" })))
      .toEqual([{ path: "a.txt", line: 1, text: "" }]);
  });

  it("R17-17 emits honest empty previews at one-unit budgets and resumes past them", async () => {
    const full = "😀" + "x".repeat(498), short = "😀" + "x".repeat(497);
    const lines = [...Array.from({ length: 23 }, () => full), short, "😀", "😀"];
    for (const options of [{}, { enabled: true }] satisfies WorkspaceRetrievalOptions[]) {
      for (const [query, matchStart, matchEnd] of [["😀", 0, 2], ["\ud83d", 0, 1], ["\ude00", 1, 2]] as const) {
        const session = await fixture(lines.join("\n"), options);
        const first = await session.execute({ query, maxResults: 25 });
        const found = hits(first);
        expect(found).toHaveLength(25);
        expect(found.slice(0, 24)).toEqual(lines.slice(0, 24).map((text, index) => ({ path: "a.txt", line: index + 1, text })));
        // A one-unit witness inside a two-unit scalar still cannot be displayed safely.
        expect(found[24]).toEqual({ path: "a.txt", line: 25, text: "", preview: {
          offset: 0, end: 0, matchStart, matchEnd, clippedBefore: false,
          clippedAfter: true, matchClipped: true, unit: "utf16"
        } });
        expect(found.reduce((sum, hit) => sum + hit.text.length, 0)).toBe(11_999);
        if (options.enabled) {
          expect(typeof first.nextCursor).toBe("string");
          const rest = await session.execute({ query, maxResults: 25, cursor: first.nextCursor! });
          expect(hits(rest)).toEqual([{ path: "a.txt", line: 26, text: "😀" }]);
          expect(rest).toMatchObject({ status: "complete", truncated: false });
          expect(rest.nextCursor).toBeUndefined();
        }
      }
    }
  });
});

describe("search preview predecessor-window regressions", () => {
  it("R17-18 minimizes nonmonotonic provenance and expires predecessors outside repeat bounds", () => {
    // Alternative lengths make start provenance nonmonotonic across reachable ends:
    // (abcd|b) on abcd reaches end 2 from start 1, then end 4 from start 0.
    const cases: Array<[string, string, { start: number; end: number } | undefined]> = [
      ["(?:abcd|b).{0,2}$", "abcd", { start: 0, end: 4 }],
      ["(?:b|abcd).{0,2}$", "abcd", { start: 0, end: 4 }],
      ["(?:a|bcd).{0,2}$", "abcd", { start: 1, end: 4 }],
      ["(?:abcd|b).{1,2}$", "abcd", { start: 1, end: 4 }],
      ["(?:a|abcd).{0}$", "abcd", { start: 0, end: 4 }],
      ["(?:ab|a)b{0,2}c", "zabbc", { start: 1, end: 5 }],
      ["(?:ab|a)b{0,1}c", "zabbbc", undefined],
      ["(?:a|bc)d{1,3}e", "addxbcddde", { start: 4, end: 10 }],
      ["(?:abcd|b).+$", "abcde", { start: 0, end: 5 }],
      ["(?:abcd|b).{0,2}", "abcd", { start: 0, end: 4 }],
      [String.raw`(?:ab|b)\b`, "ab ", { start: 0, end: 2 }]
    ];
    for (const [query, line, expected] of cases) {
      const regex = compileSafeSearchRegex(query);
      expect(regex.span(line), JSON.stringify({ query, line })).toEqual(expected);
      expect(regex.test(line)).toBe(expected !== undefined);
    }
  });
});
