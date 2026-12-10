import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { advanceConsoleValueWait, type ConsoleValueWait, redactPageLogConsoleRecord } from "./page-logs.js";
import { loadPinnedOracle, type OracleRedactor } from "./page-logs-r19-oracles.test-support.js";

/**
 * Round 12d (r20), URLPATH-1: a cut that HEAD makes inside a URL PATH, in front of dot segments, must never keep path text that round 10's projection of
 * the longer prefix (or of the whole URL) popped. Projecting a shorter prefix of a URL is not a subset of projecting the whole URL: `/KEEP/basic` keeps `KEEP`,
 * `/KEEP/basic/../../../v` does not.
 *
 * Each case asserts kept-text monotonicity against the PINNED round 10 redactor (`test/fixtures/page-logs-r10-source.json`, sha256 checked on load): every
 * word of HEAD's kept text (a URL path segment, a host label, a scheme, any other run of URL characters; `[REDACTED]` and `[REDACTED-URL]` are the
 * withholding markers and are left out) is a prefix of a word of round 10's kept text, and no synthetic `QZ9...` marker is kept more often than round 10 kept it.
 * Synthetic markers only.
 */
let r10: OracleRedactor;
let dispose: () => void = () => {};
beforeAll(async () => {
  const loaded = await loadPinnedOracle("r10");
  r10 = loaded.module;
  dispose = loaded.dispose;
}, 600_000);
afterAll(() => dispose());

const WITHHOLDING = /\[REDACTED(?:-URL)?\]|\[omega truncated \d+ chars\]/gu;
/** The words of a kept text: runs of URL characters other than the separators, lower-cased (the parser lower-cases a host). */
const keptWords = (text: string): string[] => text.replace(WITHHOLDING, " ").toLowerCase().split(/[^a-z0-9%_~+-]+/u).filter((word) => word.length > 0);
const MARKER = /qz9[a-z0-9]*/gu;
const markerCounts = (text: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const match of text.toLowerCase().matchAll(MARKER)) counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
  return counts;
};

/** What HEAD keeps that round 10's kept text lacks: words that are not a prefix of one of round 10's words, and markers kept more often. Empty when HEAD keeps a subset. */
function keptBeyond(headText: string, oracleText: string): string[] {
  const oracleWords = keptWords(oracleText);
  const extra = keptWords(headText).filter((word) => !oracleWords.some((oracle) => oracle.startsWith(word)));
  const oracleMarkers = markerCounts(oracleText);
  for (const [marker, count] of markerCounts(headText)) if (count > (oracleMarkers.get(marker) ?? 0)) extra.push(`${marker} x${count}`);
  return [...new Set(extra)];
}

/** Two literal backslashes and `n`: the backslash run CREDENTIAL_SCHEME_RUN reads as one blank, and round 10 does not. */
const RUN = "\\\\n";

/** The cases, each a cut only HEAD makes (a backslash run after Bearer or Basic, or a marked reading of C1 string controls) followed by dot segments. */
const URLPATH_REDS: readonly (readonly [string, string])[] = [
  ["W1: marked reading, literal dot segments", "https://a.test/KEEP/basic\u009d/../../../\u009cv"],
  ["W2: Bearer and a backslash run, literal dot segments", "https://h/KEEP/Bearer\\\\nzz/../../../../x"],
  ["%2e%2e segments", `https://h/QZ9KEEP/Bearer${RUN}zz/%2e%2e/%2e%2e/%2e%2e/%2e%2e/x`],
  ["%2E. segments", `https://h/QZ9KEEP/Bearer${RUN}zz/%2E./%2E./%2E./%2E./x`],
  [".%2e segments", `https://h/QZ9KEEP/Bearer${RUN}zz/.%2e/.%2e/.%2e/.%2e/x`],
  ["backslash-as-slash dot segments", `https://h/QZ9KEEP/Bearer${RUN}zz\\..\\..\\..\\..\\x`],
  ["mixed slash and backslash dot segments", `https://h/QZ9KEEP/Bearer${RUN}zz/..\\../..\\../x`],
  ["three slashes after the scheme", `https:///h/QZ9KEEP/Bearer${RUN}zz/../../../../x`],
  ["five slashes after the scheme", `https://///h/QZ9KEEP/Bearer${RUN}zz/../../../../x`],
  ["a backslash ends the authority", `https://h\\QZ9KEEP/Bearer${RUN}zz/../../../../x`],
  ["dot segments right after the cut", `https://h/QZ9KEEP/Bearer${RUN}../../../x`],
  ["dot segments several segments after the cut", `https://h/QZ9KEEP/Bearer${RUN}zz/a/b/c/../../../../../../x`],
  ["Basic and a backslash run", `https://h/QZ9KEEP/Basic${RUN}zz/../../../x`],
  ["Basic and three backslashes", "https://h/QZ9KEEP/Basic\\\\\\nzz/../../x"],
  ["http", `http://h/QZ9KEEP/Bearer${RUN}zz/../../../../x`],
  ["marked reading, %2e%2e segments", "https://a.test/QZ9KEEP/bearer\u009d/%2e%2e/%2e%2e/%2e%2e/\u009cv"],
  ["marked reading, backslash dot segments", "https://a.test/QZ9KEEP/basic\u009d\\..\\..\\..\\\u009cv"],
  ["marked reading, %2E. and .%2e segments", "https://a.test/QZ9KEEP/Basic\u009d/%2E./.%2e/%2e%2e/\u009cv"],
  ["marked reading, userinfo and port", "https://u:p@a.test:8443/QZ9KEEP/basic\u009d/../../../\u009cv"],
  // The URL match ends before trailing punctuation, so the last segment is a dot segment once `,` or `)` is left out.
  ["trailing comma after a .%2e segment", "http://e/KEEP/Basic\\\\tzz/.%2e,"],
  ["trailing parenthesis after a %2e%2e segment", "https://h/QZ9KEEP/Bearer\\\\nzz/%2e%2e)"],
  ["trailing period after a %2E. segment", `https://h/QZ9KEEP/Bearer${RUN}zz/%2E..`],
  // The projection also trims trailing C0 controls and blanks after the punctuation: the last segment is a dot segment once they are left out (security lens).
  ["a C0 control after a .. segment", "https://h.test/QZ9A/Bearer\\\\nQZ9B/..\u0001"],
  ["a NUL after a %2e%2e segment", "https://h.test/QZ9A/Bearer\\\\nQZ9B/%2e%2e\u0000"],
  ["a C0 control between a .. segment and a parenthesis", "https://h.test/QZ9A/Bearer\\\\nQZ9B/..\u0001)"],
  ["a NUL run and a question mark after %2e%2e", "HTTPS://a.QZ9HB/QZ9P31816\\/QZ9P31817/bearer\\\\t/%2e%2e\u0000\u0000?"],
  ["backspace and a C0 control after .%2E, then text", "QZ9PRE http://QZ9HC:8080\\\\/QZ9P86021/Basic\\\\\\r/.%2E\b\u0001 y"],
  ["the input bound right after ..\\u0001", `https://p.test/?q=${"q".repeat(4096 - 18 - 1 - 32)} https://h/QZ9A/Bearer\\\\nQZ9B/..\u0001QZ9TAIL/QZ9MORE`],
  // Round 10 can cut inside a segment (at an escape still undecoded after the last level), so its prefix can end in a dot segment the whole segment is not (security lens rerun).
  ["round 10 cuts inside %2e%2e%25...", "https://h.test/QZ9A/Bearer\\\\nQZ9B/%2e%2e%2525252525252525252541"],
  // A prefix that ends at the authority end loses trailing `]`, `)`, `:` or a C0 control of the authority to the projection's trim, so a host or port that does not
  // parse in the whole URL parses in the prefix (final security lens).
  ["a host that ends in ], round 10's Bearer rule", "https://QZ9HOSTA]/x/Bearer\\nzz/../y"],
  ["a host that ends in ], a backslash run", "https://QZ9HOSTE]/x/Bearer\\\\\\nzz/../y"],
  ["a host that ends in ], a marked reading", "https://QZ9HOSTF]/x/bearer\u009dQZ9PAY\u009c/../y"],
  ["a port that ends in )", "https://QZ9HOSTG:8)/a/Basic\\\\tqq/%2e%2e/y"],
  ["an empty port ::", "GET https://QZ9H2.ex::/bearer=QZ9V/%2e./.x/QZ9S1/QZ9S2\\\\/QZ9S3 done"],
  ["a host that ends in a C0 control", "http:\\\\/\\\\/QZ9H9\u001f\\QZ9S1/QZ9S2\\\\/..\\.../password=/%252e"],
  // The cut falls inside a URL's scheme, or right after its `:`, with no `:/` in front of it (final security lens; BASE keeps the same).
  ["a cut inside the scheme", "Bearer\\\\nzzhttps://h/QZ9P"],
  ["a cut inside the scheme, Basic and t", "Basic\\\\tQZ9TOKx9http://h/p"],
  ["a cut inside the scheme, an encoded backslash run", "Bearer%5C%5Cnqhttps://h/QZ9P"],
  ["a cut right after the scheme colon", "httpbearer\u009dbearer\\\\\\\\\\\\n://a.QZ9HOSTB).\\\\/QZ9P47267"],
];

/** The same shapes where round 10 cuts at the same place (token=) or the scheme is not projected (wss): no HEAD-only cut, so they hold at BASE too; kept as guards. */
const URLPATH_GUARDS: readonly (readonly [string, string])[] = [
  ["token= and dot segments", "https://h/QZ9KEEP/token=zz/../../../x"],
  ["token= and a backslash run", `https://h/QZ9KEEP/token=${RUN}zz/../../../../x`],
  ["token, a marked reading and =", "https://a.test/QZ9KEEP/token\u009d/../../../\u009c=v"],
  ["wss, Bearer and a backslash run", `wss://h/QZ9KEEP/Bearer${RUN}zz/../../../../x`],
  ["wss, marked reading", "wss://h/QZ9KEEP/basic\u009d/../../../\u009cv"],
  ["no dot segment after the cut", `https://h/QZ9KEEP/Bearer${RUN}zz/QZ9TAIL/x`],
  // The same undecoded-escape shapes where round 10's prefix pops nothing HEAD keeps.
  ["undecoded escape, round 10 cuts inside %2e%25...", "https://h.test/QZ9A/Bearer\\\\nQZ9B/%2e%2525252525252525252541"],
  ["undecoded escape, round 10 cuts inside ..%25...", "https://h.test/QZ9A/Bearer\\\\nQZ9B/..%2525252525252525252541"],
  ["undecoded escape, round 10 cuts inside .%2E%25... after more segments", "https://h.test/QZ9A/Bearer\\\\nQZ9B/QZ9C/.%2E%2525252525252525252541/QZ9D"],
];

describe("round 12d (r20): a cut inside a URL path never keeps path text that round 10's projection dropped (URLPATH-1)", () => {
  it("W1 and W2 replace the whole URL in front of the cut", () => {
    expect(redactPageLogConsoleRecord("https://a.test/KEEP/basic\u009d/../../../\u009cv").text).toBe("[REDACTED]");
    expect(redactPageLogConsoleRecord("see https://h/KEEP/Bearer\\\\nzz/../../../../x").text).toBe("see [REDACTED]");
  });

  for (const [name, input] of URLPATH_REDS) {
    it(`keeps a subset of round 10: ${name}`, () => {
      const mine = redactPageLogConsoleRecord(input).text;
      const round10 = r10.redactPageLogConsoleRecord(input).text;
      expect({ input, mine, round10, beyond: keptBeyond(mine, round10) }).toEqual({ input, mine, round10, beyond: [] });
      expect(mine).not.toMatch(/keep/iu);
    });
  }

  for (const [name, input] of URLPATH_GUARDS) {
    it(`guard, keeps a subset of round 10: ${name}`, () => {
      const mine = redactPageLogConsoleRecord(input).text;
      const round10 = r10.redactPageLogConsoleRecord(input).text;
      expect({ input, mine, round10, beyond: keptBeyond(mine, round10) }).toEqual({ input, mine, round10, beyond: [] });
    });
  }

  it("the comparison bites: it reports the words HEAD kept at BASE", () => {
    expect(keptBeyond("https://a.test/KEEP/basic[REDACTED]", "https://a.test/%C2%9C[REDACTED]")).toEqual(["keep", "basic"]);
    expect(keptBeyond("https://h/KEEP/Bearer//n[REDACTED]", "https://h/x")).toEqual(["keep", "bearer", "n"]);
    expect(keptBeyond("https://h/[REDACTED]", "https://h/x")).toEqual([]);
    expect(keptBeyond("https://h/qz9a qz9a", "https://h/qz9a")).toEqual(["qz9a x2"]);
  });
});

/** A record that awaits a value by the backslash-run rule only, so its wait is kept apart (`consoleAwaitingApartByLevel`). */
const RUN_OPENER = "zz bearer\\\\n";

describe("round 12d (r20): the waits apart are maxed and dropped once stale (EV-P3-1)", () => {
  it("the record opens a wait apart, not a plain one", () => {
    const wait: ConsoleValueWait = { consoleAwaitingValue: undefined };
    advanceConsoleValueWait(wait, "log", RUN_OPENER, 0);
    expect([...(wait.consoleAwaitingApartByLevel ?? [])]).toEqual([["log", 0]]);
    expect(wait.consoleAwaitingByLevel?.size ?? 0).toBe(0);
  });

  it("an any-level wait is never moved to an earlier time by a record with an earlier clock", () => {
    const wait: ConsoleValueWait = { consoleAwaitingValue: undefined };
    for (let index = 0; index < 32; index += 1) advanceConsoleValueWait(wait, `t${index}`, RUN_OPENER, 5000);
    advanceConsoleValueWait(wait, "late", RUN_OPENER, 5100);
    expect(wait.consoleAwaitingAnyLevelSince).toBe(5100);
    advanceConsoleValueWait(wait, "early", RUN_OPENER, 4500);
    expect(wait.consoleAwaitingAnyLevelSince).toBe(5100);
    // 950 ms after the latest any-level wait: still withheld, whatever the level.
    expect(advanceConsoleValueWait(wait, "other", "QZ9VALUE", 6050).withheld).toBe(true);
  });

  it("a wait apart older than the window is dropped, so stale levels do not fill the map", () => {
    const wait: ConsoleValueWait = { consoleAwaitingValue: undefined };
    for (let index = 0; index < 32; index += 1) advanceConsoleValueWait(wait, `t${index}`, RUN_OPENER, 0);
    expect(wait.consoleAwaitingApartByLevel?.size).toBe(32);
    advanceConsoleValueWait(wait, "x", RUN_OPENER, 5000);
    expect([...(wait.consoleAwaitingApartByLevel ?? [])]).toEqual([["x", 5000]]);
    expect(wait.consoleAwaitingAnyLevelSince).toBeUndefined();
    // The new wait still withholds its own level's next record.
    expect(advanceConsoleValueWait(wait, "x", "QZ9VALUE", 5500).withheld).toBe(true);
  });

  it("a wait apart inside the window, or from a later clock, is kept", () => {
    const wait: ConsoleValueWait = { consoleAwaitingValue: undefined };
    advanceConsoleValueWait(wait, "a", RUN_OPENER, 1000);
    advanceConsoleValueWait(wait, "b", RUN_OPENER, 1500);
    advanceConsoleValueWait(wait, "c", "plain text", 1900);
    expect([...(wait.consoleAwaitingApartByLevel ?? [])]).toEqual([["a", 1000], ["b", 1500]]);
    expect(advanceConsoleValueWait(wait, "a", "QZ9VALUE", 2000).withheld).toBe(true);
    // 2600 is more than the window after 1500: b is dropped by the next record.
    advanceConsoleValueWait(wait, "d", RUN_OPENER, 2600);
    expect([...(wait.consoleAwaitingApartByLevel ?? [])]).toEqual([["d", 2600]]);
    // A record with an earlier clock drops nothing that started later than it.
    advanceConsoleValueWait(wait, "e", "plain text", 2000);
    expect([...(wait.consoleAwaitingApartByLevel ?? [])]).toEqual([["d", 2600]]);
  });
});
