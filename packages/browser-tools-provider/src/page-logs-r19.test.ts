import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { advanceConsoleValueWait, redactPageLogConsoleRecord, type ConsoleValueWait } from "./page-logs.js";
import { headPageLogsSource, loadPageLogsSource, loadPinnedOracle, ORACLE_SHA256, pinnedSource, relativeImports, sha256, type OracleRedactor } from "./page-logs-r19-oracles.test-support.js";

/**
 * Round 12c (W3c): the defects a CU adversarial review found at the round 12 W3 head (06ff4e81), confirmed by fi-security.
 *  1. A cut inside the authority of an absolute URL: the projection of the cut prefix read the userinfo as the host and kept it.
 *  2. Level eviction: an await HEAD adds and round 10 does not filled the 32 pending levels and dropped an earlier level's wait.
 *  3. The fi-security P3s (c), (d) and (e) that a test can hold.
 * Every comparison is of KEPT TEXT against the pinned round 10 oracle: no synthetic marker present at HEAD that round 10's kept text lacks.
 * The markers are synthetic: every one starts with `qz9` (any case; a URL host is lower-cased by the parser).
 */
const r10 = await loadPinnedOracle("r10");
const disposers: (() => void)[] = [r10.dispose];
afterAll(() => { for (const dispose of disposers) dispose(); });

const MARKER = /qz9[a-z0-9]*/giu;
const markers = (text: string): Set<string> => new Set([...text.matchAll(MARKER)].map((match) => match[0].toLowerCase()));
/** The markers HEAD keeps that the oracle's kept text lacks. */
const keptMore = (head: string, oracle: string): string[] => { const base = markers(oracle); return [...markers(head)].filter((marker) => !base.has(marker)); };
const bs = (count: number): string => "\\".repeat(count);

describe("round 12c item 1: the oracles are pinned", () => {
  it("the round 10 fixtures hash to the round 10 blob sums, and every relative import of the oracle is a pinned fixture", () => {
    expect(ORACLE_SHA256).toEqual({
      r10PageLogs: "0059bc78b1fd28e76b687e32dad55bbc12ce47712cd31a30853daf549df7d99a",
      r10CredentialSafeUrl: "d283352a051a094d0241c4eac50880575df0d7d0b3b84cb2424622cb9170e2ef",
      r10OwnFields: "1b38cd482f21eaafacacf3d7b67f4779c8691aeb3b60b27a06b1ccf72d8a8ecc",
      r11PageLogs: "9edd41ae2f731295046349aa405ea7fa8d0c2cebe8b9d750f5d19c6eb7e82bf3",
      basePageLogs: "db9d974c1f8782f5108904ace947232b9056eee185802f96c52bb3d5a615d4e6",
    });
    const source = pinnedSource("page-logs-r10-source.json", ORACLE_SHA256.r10PageLogs);
    expect(relativeImports(source).sort()).toEqual(["./credential-safe-url.js", "./own-fields.js"]);
    expect(sha256(pinnedSource("page-logs-r10-credential-safe-url.json", ORACLE_SHA256.r10CredentialSafeUrl))).toBe(ORACLE_SHA256.r10CredentialSafeUrl);
    expect(relativeImports(pinnedSource("page-logs-r10-credential-safe-url.json", ORACLE_SHA256.r10CredentialSafeUrl))).toEqual([]);
    expect(relativeImports(pinnedSource("page-logs-r10-own-fields.json", ORACLE_SHA256.r10OwnFields))).toEqual([]);
  });
  it("a fixture that drifts by one byte fails the load", () => {
    expect(() => pinnedSource("page-logs-r10-source.json", ORACLE_SHA256.r11PageLogs)).toThrow(/not the pinned/u);
  });
  it("the oracle module's helpers are its own copies, not the files in src/", () => {
    const written = readFileSync(path.join(r10.dir, "credential-safe-url.ts"), "utf8");
    expect(sha256(written)).toBe(ORACLE_SHA256.r10CredentialSafeUrl);
    expect(path.dirname(path.join(r10.dir, "page-logs.ts"))).not.toBe(path.dirname(fileURLToPath(import.meta.url)));
  });
  it("the stored round 10 kept texts of the await corpus (page-logs-r17-base-kept.json) are the pinned round 10 oracle's", () => {
    const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures");
    const stored = (JSON.parse(readFileSync(path.join(fixtures, "page-logs-r17-base-kept.json"), "utf8")) as { kept: Record<string, string> }).kept;
    const inputs = Object.keys(stored);
    expect(inputs.length).toBeGreaterThan(300);
    expect(inputs.filter((input) => r10.module.redactPageLogConsoleRecord(input).text !== stored[input])).toEqual([]);
  });
});

/** The kept text HEAD and round 10 make of one record, and the markers only HEAD keeps. */
function compare(input: string, module: OracleRedactor = { redactPageLogConsoleRecord, advanceConsoleValueWait }): { head: string; base: string; more: string[] } {
  const head = module.redactPageLogConsoleRecord(input).text;
  const base = r10.module.redactPageLogConsoleRecord(input).text;
  return { head, base, more: keptMore(head, base) };
}

/** Backslash runs written the ways the decoder reads them: each is `count` backslashes once decoded. */
const ENCODED_RUNS: Readonly<Record<string, (count: number) => string>> = {
  "&bsol;": (count) => "&bsol;".repeat(count),
  "&#92;": (count) => "&#92;".repeat(count),
  "\\x5c": (count) => "\\x5c".repeat(count),
  "%5C": (count) => "%5C".repeat(count),
  "%255C": (count) => "%255C".repeat(count),
  raw: (count) => bs(count),
};

describe("round 12c RED 1: a cut inside a URL's authority keeps no userinfo", () => {
  it("the review's exact input keeps no part of the userinfo, as round 10 kept none", () => {
    const input = "https://qz9mark.Bearer&bsol;&bsol;nx@h/p";
    const { head, base } = compare(input);
    expect(base).toBe("https://h/p");
    expect(head.toLowerCase()).not.toContain("qz9mark");
  });
  const cases: string[] = [];
  for (const scheme of ["https", "http"]) {
    for (const word of ["Bearer", "Basic", "bearer"]) {
      for (const count of [2, 3, 4, 17]) {
        for (const [name, run] of Object.entries(ENCODED_RUNS)) {
          if (name !== "&bsol;") continue;
          cases.push(`${scheme}://qz9mark.${word}${run(count)}nx@h/p`);
          cases.push(`${scheme}://qz9user.${word}${run(count)}n:QZ9PASS@host/p tail`);
          cases.push(`GET ${scheme}://qz9mark.${word}${run(count)}rQZ9PASS@h/p?q=1 200`);
        }
      }
    }
  }
  for (const input of cases) {
    it(JSON.stringify(input), () => {
      const { head, base, more } = compare(input);
      expect(more, `HEAD kept ${JSON.stringify(head)}, round 10 kept ${JSON.stringify(base)}`).toEqual([]);
    });
  }
});

describe("round 12c lens: a cut inside the authority of a URL with more than two slashes or backslashes keeps no userinfo", () => {
  // The URL parser skips every slash and backslash after a special scheme, so `https:///u:p@h` has the userinfo `u:p`.
  for (const input of [
    "https:///QZ9UI.Bearer:QZ9UPW@h/p", "https:////QZ9UI.Bearer:QZ9UPW@h/p", "https://\\/QZ9UI.Bearer:QZ9UPW@h/p", "https:\\/\\/\\/QZ9UI.Bearer:QZ9UPW@h/p",
    "HTTP:///QZ9UI.Bearer:QZ9UPW@h/p", "https:///QZ9UI.Basic=QZ9UPW@h/p", "https:///QZ9UI.token=QZ9UPW@h/p",
  ]) {
    it(JSON.stringify(input), () => {
      const { head, more } = compare(input);
      expect(more).toEqual([]);
      expect(head.toLowerCase()).not.toContain("qz9ui");
    });
  }
});

describe("round 12c guard 1: the other encodings, schemes and forms keep no marker round 10 lacks", () => {
  const cases: string[] = [];
  for (const scheme of ["https", "http", "wss", "ftp", "foo"]) {
    for (const word of ["Bearer", "Basic"]) {
      for (const count of [1, 2, 3, 4, 17]) {
        for (const [, run] of Object.entries(ENCODED_RUNS)) {
          cases.push(`${scheme}://qz9mark.${word}${run(count)}nx@h/p`);
          cases.push(`${scheme}://qz9user:QZ9PASS.${word}${run(count)}nx@host/p`);
          cases.push(`${scheme}://${word}${run(count)}nqz9user:QZ9PASS@host/p`);
        }
      }
    }
  }
  it(`${cases.length} inputs`, () => {
    const found = cases.map((input) => ({ input, ...compare(input) })).filter((entry) => entry.more.length > 0);
    expect(found).toEqual([]);
  });
});

/** Shown text of each call of a sequence: `[REDACTED]` when withheld, else the record's kept text. */
function shown(module: Pick<OracleRedactor, "advanceConsoleValueWait">, calls: readonly (readonly [string, string, number])[]): string[] {
  const wait: ConsoleValueWait = { consoleAwaitingValue: undefined };
  return calls.map(([type, text, now]) => {
    const out = module.advanceConsoleValueWait(wait, type, text, now);
    return out.withheld ? "[REDACTED]" : out.record.text;
  });
}
/** The calls where HEAD shows a marker that round 10's shown text lacks. */
function sequenceKeptMore(calls: readonly (readonly [string, string, number])[], head: Pick<OracleRedactor, "advanceConsoleValueWait"> = { advanceConsoleValueWait }): { index: number; head: string; base: string; more: string[] }[] {
  const now = shown(head, calls);
  const base = shown(r10.module, calls);
  return now.map((text, index) => ({ index, head: text, base: base[index]!, more: keptMore(text, base[index]!) })).filter((entry) => entry.more.length > 0);
}

describe("round 12c RED 2: an await that round 10 does not make never drops another level's wait", () => {
  const evictionSequence = (ending: string, count: number, first = "password:"): [string, string, number][] => [
    ["warning", first, 0],
    ...Array.from({ length: count }, (_unused, index): [string, string, number] => [`t${index}`, `zz bearer${ending}`, 1 + index]),
    ["warning", "QZ9TOKEN", 1 + count],
  ];
  for (const ending of [`${bs(2)}n`, `${bs(3)}r`, `${bs(4)}t`, `${bs(17)}n`, `${bs(40)}n`]) {
    for (const count of [32, 33, 40]) {
      it(`1 pending level, ${count} new types ending ${JSON.stringify(ending)}, then the value`, () => {
        expect(sequenceKeptMore(evictionSequence(ending, count))).toEqual([]);
      });
    }
  }
  it("the first level waits with Authorization: Bearer as well", () => {
    expect(sequenceKeptMore(evictionSequence(`${bs(2)}n`, 32, "Authorization: Bearer"))).toEqual([]);
  });
  it("records ending in 17 or more backslashes and n with no scheme word do not drop the wait either", () => {
    const calls: [string, string, number][] = [["log", "token:", 0], ...Array.from({ length: 40 }, (_unused, index): [string, string, number] => [`u${index}`, `zz${bs(17 + index)}n`, 1 + index]), ["log", "QZ9TOKEN", 50]];
    expect(sequenceKeptMore(calls)).toEqual([]);
  });
});

describe("round 12c RED 3: fi-security P3 (e): a run of more than 16 backslashes fails closed only after a scheme word or a key pattern", () => {
  for (const text of [`hello${bs(17)}n`, `x ${bs(40)}r`, `plain words ${bs(200)}t`, `${bs(17)}n`]) {
    it(`${JSON.stringify(text.length > 60 ? `${text.slice(0, 30)}…` : text)} does not await (round 10 does not)`, () => {
      expect(r10.module.redactPageLogConsoleRecord(text).awaitsValue).toBe(false);
      expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(false);
    });
  }
  for (const text of [`Bearer${bs(17)}n`, `Authorization: Bearer ${bs(40)}n`, `zz bearer)${bs(17)}n`, `x Basic ${bs(17)}t`, `token=${bs(17)}n`, `password ${bs(20)}r`]) {
    it(`${JSON.stringify(text)} still awaits`, () => {
      if (r10.module.redactPageLogConsoleRecord(text).awaitsValue) expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
      expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
    });
  }
});

describe("round 12c P3 (c): the fail-closed return for a run of more than 16 backslashes after Bearer is held by a test", () => {
  const text = `zz bearer)${bs(17)}n`;
  it("HEAD awaits a value after the record", () => {
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
  });
  it("the check bites: HEAD with that return removed does not await", async () => {
    const source = headPageLogsSource();
    // The fail-closed return: at BASE `if (run > BEARER_ESCAPE_UNITS_MAX) return true;`, since round 12c the return after a scheme word or a key pattern in endsWithBearer.
    const rule = /^\s*if \((?:run > BEARER_ESCAPE_UNITS_MAX|read\.longRunBefore !== undefined[^\n]*)\) return true;\n/mu;
    expect(source).toMatch(rule);
    const mutant = await loadPageLogsSource("r19-mutant-c", source.replace(rule, "\n"));
    disposers.push(mutant.dispose);
    expect(mutant.module.redactPageLogConsoleRecord(text).awaitsValue).toBe(false);
  });
});

describe("round 12c: the eviction check bites", () => {
  it("a redactor that never withholds shows the value round 10 withheld", () => {
    const never: Pick<OracleRedactor, "advanceConsoleValueWait"> = {
      advanceConsoleValueWait: (wait, type, text, now) => ({ ...advanceConsoleValueWait(wait, type, text, now), withheld: false }),
    };
    expect(sequenceKeptMore([["log", "password:", 0], ["log", "QZ9TOKEN", 1]], never).length).toBe(1);
  });
});

/** How often each synthetic marker occurs in a kept text, case-insensitively. */
const markerCountMap = (text: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const match of text.matchAll(MARKER)) { const marker = match[0].toLowerCase(); counts.set(marker, (counts.get(marker) ?? 0) + 1); }
  return counts;
};
/** The markers HEAD keeps more often than the oracle's kept text holds them, with HEAD's count and the oracle's. */
const keptMoreOften = (head: string, oracle: string): string[] => {
  const counts = markerCountMap(oracle);
  return [...markerCountMap(head)].filter(([marker, count]) => count > (counts.get(marker) ?? 0)).map(([marker, count]) => `${marker} ${count} > ${counts.get(marker) ?? 0}`);
};

/** The fixed records of the RED 1, lens and guard 1 cases above, rebuilt in the same order. */
function fixedRecordCases(): string[] {
  const cases: string[] = ["https://qz9mark.Bearer&bsol;&bsol;nx@h/p"];
  for (const scheme of ["https", "http"]) {
    for (const word of ["Bearer", "Basic", "bearer"]) {
      for (const count of [2, 3, 4, 17]) {
        const run = ENCODED_RUNS["&bsol;"]!;
        cases.push(`${scheme}://qz9mark.${word}${run(count)}nx@h/p`);
        cases.push(`${scheme}://qz9user.${word}${run(count)}n:QZ9PASS@host/p tail`);
        cases.push(`GET ${scheme}://qz9mark.${word}${run(count)}rQZ9PASS@h/p?q=1 200`);
      }
    }
  }
  cases.push(
    "https:///QZ9UI.Bearer:QZ9UPW@h/p", "https:////QZ9UI.Bearer:QZ9UPW@h/p", "https://\\/QZ9UI.Bearer:QZ9UPW@h/p", "https:\\/\\/\\/QZ9UI.Bearer:QZ9UPW@h/p",
    "HTTP:///QZ9UI.Bearer:QZ9UPW@h/p", "https:///QZ9UI.Basic=QZ9UPW@h/p", "https:///QZ9UI.token=QZ9UPW@h/p",
  );
  for (const scheme of ["https", "http", "wss", "ftp", "foo"]) {
    for (const word of ["Bearer", "Basic"]) {
      for (const count of [1, 2, 3, 4, 17]) {
        for (const [, run] of Object.entries(ENCODED_RUNS)) {
          cases.push(`${scheme}://qz9mark.${word}${run(count)}nx@h/p`);
          cases.push(`${scheme}://qz9user:QZ9PASS.${word}${run(count)}nx@host/p`);
          cases.push(`${scheme}://${word}${run(count)}nqz9user:QZ9PASS@host/p`);
        }
      }
    }
  }
  return cases;
}

/** The fixed call sequences of the RED 2 cases above, rebuilt in the same order. */
function fixedSequenceCases(): [string, string, number][][] {
  const evictionSequence = (ending: string, count: number, first = "password:"): [string, string, number][] => [
    ["warning", first, 0],
    ...Array.from({ length: count }, (_unused, index): [string, string, number] => [`t${index}`, `zz bearer${ending}`, 1 + index]),
    ["warning", "QZ9TOKEN", 1 + count],
  ];
  const sequences: [string, string, number][][] = [];
  for (const ending of [`${bs(2)}n`, `${bs(3)}r`, `${bs(4)}t`, `${bs(17)}n`, `${bs(40)}n`]) for (const count of [32, 33, 40]) sequences.push(evictionSequence(ending, count));
  sequences.push(evictionSequence(`${bs(2)}n`, 32, "Authorization: Bearer"));
  sequences.push([["log", "token:", 0], ...Array.from({ length: 40 }, (_unused, index): [string, string, number] => [`u${index}`, `zz${bs(17 + index)}n`, 1 + index]), ["log", "QZ9TOKEN", 50]]);
  return sequences;
}

describe("round 12d (r20): on the fixed cases HEAD keeps no marker more often than round 10 (counts, not only sets)", () => {
  it("the count comparison bites: a marker kept twice where round 10 kept it once is reported", () => {
    expect(keptMoreOften("https://h/QZ9PATH/QZ9PATH", "https://h/qz9path")).toEqual(["qz9path 2 > 1"]);
    expect(keptMore("https://h/QZ9PATH/QZ9PATH", "https://h/qz9path")).toEqual([]);
    expect(keptMoreOften("https://h/[REDACTED]", "https://h/qz9path")).toEqual([]);
  });

  it("records: RED 1, lens and guard 1", () => {
    const cases = fixedRecordCases();
    expect(cases.length).toBe(980);
    const found = cases.map((input) => { const { head, base } = compare(input); return { input, head, base, more: keptMoreOften(head, base) }; }).filter((entry) => entry.more.length > 0);
    expect(found).toEqual([]);
  });

  it("call sequences: RED 2", () => {
    const found: { sequence: number; index: number; head: string; base: string; more: string[] }[] = [];
    fixedSequenceCases().forEach((calls, sequence) => {
      const now = shown({ advanceConsoleValueWait }, calls);
      const base = shown(r10.module, calls);
      now.forEach((text, index) => { const more = keptMoreOften(text, base[index]!); if (more.length > 0) found.push({ sequence, index, head: text, base: base[index]!, more }); });
    });
    expect(found).toEqual([]);
  });
});
