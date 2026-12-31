import { describe, expect, it } from "vitest";

import {
  societyCriterionExactClaims,
  societyCriterionIsMachineCheckable,
  societyCriterionTextClaims,
} from "./society-criterion-contract.js";

describe("societyCriterionExactClaims", () => {
  it("requires an exactness marker before reading any quote", () => {
    expect(societyCriterionExactClaims('output contains "package.json"')).toEqual([]);
    expect(societyCriterionExactClaims('output contains exactly "package.json"')).toEqual(["package.json"]);
    expect(societyCriterionExactClaims('verbatim "alpha" appears')).toEqual(["alpha"]);
  });

  it("reads a conjunction of distinct quoted claims across quote styles", () => {
    expect(societyCriterionExactClaims(
      'file listing contains exactly "package.json" and \'tsconfig.json\' and `vitest.config.ts`'
    )).toEqual(["package.json", "tsconfig.json", "vitest.config.ts"]);
  });

  it("de-duplicates and bounds the claim list", () => {
    expect(societyCriterionExactClaims('exactly "a" and "a" and "b"')).toEqual(["a", "b"]);
    const many = `exactly ${Array.from({ length: 20 }, (_, i) => `"claim-${i}"`).join(" and ")}`;
    expect(societyCriterionExactClaims(many)).toHaveLength(16);
  });

  it("does not read an apostrophe inside a word as a quote (SOC-A verify MEDIUM-1)", () => {
    expect(societyCriterionExactClaims("gives the author's exact title from the book's cover")).toEqual([]);
    expect(societyCriterionExactClaims("names exactly 'Canberra', the capital's name")).toEqual(["Canberra"]);
    expect(societyCriterionExactClaims("quotes exactly 'it's here' from the log")).toEqual(["it's here"]);
    expect(societyCriterionExactClaims('names exactly "the author\'s title"')).toEqual(["the author's title"]);
  });

  it("ignores empty and unterminated quotes", () => {
    expect(societyCriterionExactClaims('exactly "" appears')).toEqual([]);
    expect(societyCriterionExactClaims('exactly "unterminated')).toEqual([]);
  });

  it("reads no claims from quoting that is not well-formed: exactly authors' 'A'", () => {
    // At c1cc26894 the quote after `authors` was skipped and `'A'` was read: ["A"]. The reader at e32fc3759 read
    // none. That stray closing quote closes nothing, so the criterion's quoting is not well-formed: no claims.
    expect(societyCriterionExactClaims("exactly authors' 'A'")).toEqual([]);
    expect(societyCriterionIsMachineCheckable("exactly authors' 'A'")).toBe(false);
    // Other leftover marks: an unterminated quote after a claim, a stray double quote, a quote opening inside a
    // single-quoted claim, an empty claim, and a claim that holds its own mark.
    expect(societyCriterionExactClaims('exactly "a" and "b')).toEqual([]);
    expect(societyCriterionExactClaims("exactly 'A' since the '90s")).toEqual([]);
    expect(societyCriterionExactClaims('exactly "Dune" by the Herberts\' estate')).toEqual([]);
    expect(societyCriterionExactClaims("exactly 'a 'b c'")).toEqual([]);
    expect(societyCriterionExactClaims("exactly ' ' and 'A'")).toEqual([]);
    expect(societyCriterionExactClaims('exactly ""x"')).toEqual([]);
    // Well-formed quoting reads as written: an apostrophe inside a word is not a mark, wherever it is.
    expect(societyCriterionExactClaims("the author's exact title 'Dune'")).toEqual(["Dune"]);
    expect(societyCriterionExactClaims("exactly 'O'Brien' and \"the Herberts' estate\"")).toEqual(["O'Brien", "the Herberts' estate"]);
    expect(societyCriterionExactClaims("exactly 'say \"hi\"' and `x'y`")).toEqual(['say "hi"', "x'y"]);
  });

  it("reads ordinary double-quoted and backticked claims as the e32fc3759 reader did", () => {
    for (const criterion of [
      'output contains exactly "package.json"',
      'file listing contains exactly "package.json" and `vitest.config.ts`',
      'exactly "a" and "a" and "b"',
      'verbatim `npm test` then "ok"',
      'names exactly "the author\'s title"',
    ]) {
      expect(societyCriterionExactClaims(criterion), criterion).toEqual(readerAtE32fc3759(criterion));
    }
  });
});

/** The reader at e32fc3759 (before SOC-A): any quote mark, single quotes included, pairs with the next same mark. */
function readerAtE32fc3759(criterion: string): readonly string[] {
  if (!/\b(?:exact(?:ly)?|verbatim)\b/i.test(criterion)) return [];
  const claims: string[] = [];
  for (const match of criterion.matchAll(/(["'`])([^\r\n]{1,4096}?)\1/g)) {
    const claim = match[2]?.trim();
    if (claim === undefined || claim.length === 0 || claims.includes(claim)) continue;
    claims.push(claim);
    if (claims.length >= 16) break;
  }
  return claims;
}

const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /^[\p{L}\p{N}]$/u.test(ch);

/**
 * The well-formed quoting rule of `societyCriterionExactClaims`'s TSDoc, written as a scanner over characters (no
 * regular expression), as the fuzz oracle: the claims of every well-formed balanced span, in order, or
 * "malformed" when any quote mark is left over, a claim is empty, or a claim holds its own mark.
 */
function wellFormedClaims(criterion: string): readonly string[] | "malformed" {
  const chars = [...criterion];
  const claims: string[] = [];
  const endOfLine = (ch: string | undefined): boolean => ch === undefined || ch === "\n" || ch === "\r";
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;
    if (ch === '"' || ch === "`") {
      let j = i + 1;
      while (!endOfLine(chars[j]) && chars[j] !== ch) j += 1;
      if (chars[j] !== ch) return "malformed"; // unterminated on its line
      const text = chars.slice(i + 1, j).join("").trim();
      if (text.length === 0) return "malformed";
      claims.push(text);
      i = j + 1;
      continue;
    }
    if (ch === "'") {
      if (isWordChar(chars[i - 1]) && isWordChar(chars[i + 1])) { i += 1; continue; } // an apostrophe
      if (isWordChar(chars[i - 1])) return "malformed"; // a closing quote with nothing open
      let j = i + 1;
      for (; !endOfLine(chars[j]); j += 1) {
        if (chars[j] !== "'") continue;
        if (!isWordChar(chars[j + 1])) break; // the closing quote
        if (!isWordChar(chars[j - 1])) return "malformed"; // a quote that would open inside the claim
      }
      if (chars[j] !== "'") return "malformed"; // unterminated on its line
      const text = chars.slice(i + 1, j).join("").trim();
      if (text.length === 0) return "malformed";
      claims.push(text);
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return claims;
}

/** mulberry32: a small seeded PRNG, so the fuzz is the same 10,000 criteria on every run. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FUZZ_TOKENS = [
  "exactly", "verbatim", "the", "names", "and", "says", "title", "it's", "author's", "authors'", "don't", "O'Brien",
  "rock 'n' roll", "'A'", "'B C'", "'it's here'", "\"D\"", "\"the author's title\"", "`e`", "`f g`", "'", "\"", "`",
  "''", "\"\"", "'90s", "5'", "x'y", "'quoted'", "'a \"b\" c'", "\"x 'y' z\"", "caf\u00e9's", "'\u65e5\u672c'", ",", "."
] as const;
const FUZZ_SEPARATORS = [" ", " ", " ", " ", "", ", ", "\n"] as const;

describe("societyCriterionExactClaims: seeded differential fuzz against the e32fc3759 reader", () => {
  it("reads more than the e32fc3759 reader only from well-formed balanced spans, over 10,000 criteria", () => {
    const random = seeded(20261024);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    let readsMore = 0;
    let refusedWhatOldRead = 0;
    let ordinaryCompared = 0;
    for (let n = 0; n < 10_000; n += 1) {
      const words: string[] = [random() < 0.9 ? "exactly" : pick(FUZZ_TOKENS)];
      const count = 1 + Math.floor(random() * 8);
      let criterion = words[0]!;
      for (let k = 0; k < count; k += 1) criterion += pick(FUZZ_SEPARATORS) + pick(FUZZ_TOKENS);

      const now = societyCriterionExactClaims(criterion);
      const before = readerAtE32fc3759(criterion);
      const marker = /\b(?:exact(?:ly)?|verbatim)\b/i.test(criterion);
      const oracle = marker ? wellFormedClaims(criterion) : [];
      const expected = oracle === "malformed" ? [] : [...new Set(oracle)].slice(0, 16);
      expect(now, JSON.stringify(criterion)).toEqual(expected);

      // The ruling's property: a claim the e32fc3759 reader did not read comes from a well-formed balanced span.
      const added = now.filter((claim) => !before.includes(claim));
      if (added.length > 0) {
        readsMore += 1;
        expect(oracle, JSON.stringify(criterion)).not.toBe("malformed");
        for (const claim of added) expect(oracle, JSON.stringify(criterion)).toContain(claim);
      }
      if (oracle === "malformed" && before.length > 0) refusedWhatOldRead += 1;
      // Ordinary quoting (no single quote at all, well-formed) reads exactly as before.
      if (!criterion.includes("'") && oracle !== "malformed") {
        ordinaryCompared += 1;
        expect(now, JSON.stringify(criterion)).toEqual(before);
      }
    }
    // Not vacuous: the fuzz reaches both directions and the ordinary case.
    expect(readsMore).toBeGreaterThan(0);
    expect(refusedWhatOldRead).toBeGreaterThan(0);
    expect(ordinaryCompared).toBeGreaterThan(0);
  });
});

describe("societyCriterionIsMachineCheckable", () => {
  it("rejects the prose-shaped criteria measured in the durable task log", () => {
    // Verbatim from `.omega/<root>/managed/tasks/*.jsonl` on the 0-verified / 56-unverified delegation.
    for (const criterion of [
      "A single paragraph of about 60 words naming the light-dependent and light-independent stages",
      "constraints grounded in workspace evidence",
      "lane 1 completed with evidence",
      "naming at least three lines of evidence",
      "analyse the tradeoffs",
    ]) {
      expect(societyCriterionIsMachineCheckable(criterion), criterion).toBe(false);
    }
  });

  it("accepts a quoted exact claim the verifier can look for in tool output", () => {
    expect(societyCriterionIsMachineCheckable('file_list output contains exactly ".omega"')).toBe(true);
  });

  it("accepts a bare single-token literal, which is the only shape the whole-criterion path can satisfy", () => {
    // Both are live criteria that DO verify today through the verifier's whole-criterion substring path.
    expect(societyCriterionIsMachineCheckable(".omega")).toBe(true);
    expect(societyCriterionIsMachineCheckable("agent-loop.tools.v1.json")).toBe(true);
    expect(societyCriterionIsMachineCheckable("  package.json  ")).toBe(true);
  });

  it("rejects an empty or whitespace-only criterion", () => {
    expect(societyCriterionIsMachineCheckable("")).toBe(false);
    expect(societyCriterionIsMachineCheckable("   ")).toBe(false);
  });
});

describe("societyCriterionTextClaims", () => {
  it.each([
    ['The draft is removed by running exactly "rm -f draft-north.md"'],
    ["Runs exactly `rm -f draft-north.md` and `ls`"],
    ['The exact command "rm -f draft-north.md" was executed'],
    ["exactly 'ls' is run after the file is written"],
    ['Verify with exactly "ls", then "cat report.md"'],
  ])("leaves out a command the criterion says to run: %s", (criterion) => {
    expect(societyCriterionExactClaims(criterion).length).toBeGreaterThan(0);
    expect(societyCriterionTextClaims(criterion)).toEqual([]);
  });

  it.each([
    ['the answer contains exactly "all clear"', ["all clear"]],
    ['the answer names the command, exactly "npm test"', ["npm test"]],
    ['the output of the command contains exactly "ok"', ["ok"]],
    ['the note ends with exactly "Kind regards"', ["Kind regards"]],
    ['the answer names the command exactly "npm test"', ["npm test"]],
    ['the last line of the run: exactly "passed"', ["passed"]],
    ['the last line of the run exactly "passed"', ["passed"]],
    ['the summary opens with exactly "test plan"', ["test plan"]],
    ['after running exactly "ls", then exactly "all clear" appears in the answer', ["all clear"]],
    ['after running exactly "ls" the answer contains exactly "report.md"', ["report.md"]],
  ])("keeps a text the answer must hold: %s", (criterion, claims) => {
    expect(societyCriterionTextClaims(criterion)).toEqual(claims);
  });
});
