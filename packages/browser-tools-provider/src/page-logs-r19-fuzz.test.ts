import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as headModule from "./page-logs.js";
import { type ConsoleValueWait, loadPageLogsSource, loadPinnedOracle, type OracleRedactor, pinnedSource } from "./page-logs-r19-oracles.test-support.js";

/**
 * Round 12c (W3c), kept-text differential fuzz. For random console records, and for random sequences of console calls driven through one `ConsoleValueWait` per
 * module, the text HEAD keeps never holds more synthetic markers (`QZ9...`, compared case-insensitively because URL hosts are lowercased) than the text the
 * pinned round 10 redactor kept, and a single record that awaited a value at round 10 still awaits. Single records are held to BASE (the round 12 W3 head) too;
 * in sequences HEAD may keep more than BASE only where round 10 also kept the marker (BASE over-withheld), and those calls are counted, not failed.
 *
 * The generator covers absolute URLs with userinfo (a credential cut that lands inside the authority), backslash runs written raw and encoded, records around
 * the 4096-character input bound, controls, string sequences, key patterns, and sequences of 33 or more distinct console levels that each await a value (the
 * oldest pending level was evicted at BASE). The seed is fixed; `OMEGA_R19_FUZZ_SEED` and `OMEGA_R19_FUZZ_CASES` change it for another run.
 */
const SEED = Number(process.env.OMEGA_R19_FUZZ_SEED ?? 20261125);
const CASES = Math.max(2, Number(process.env.OMEGA_R19_FUZZ_CASES ?? 50_000));
const SEQUENCE_CASES = Math.max(1, Math.round(CASES / 6));
const RECORD_CASES = Math.max(1, CASES - SEQUENCE_CASES);
const MAX_EXAMPLES = 5;

const head: OracleRedactor = headModule;
let r10: OracleRedactor;
let base: OracleRedactor;
const disposers: (() => void)[] = [];
beforeAll(async () => {
  const loadedR10 = await loadPinnedOracle("r10");
  disposers.push(loadedR10.dispose);
  const loadedBase = await loadPinnedOracle("base");
  disposers.push(loadedBase.dispose);
  r10 = loadedR10.module;
  base = loadedBase.module;
}, 600_000);
afterAll(() => {
  for (const dispose of disposers) dispose();
});

/** Synthetic markers only; none is a substring of another. */
const MARKERS = ["QZ9TOKEN", "QZ9PASS", "QZ9USER", "QZ9MARK", "QZ9OSC", "QZ9CSI", "QZ9DCS", "QZ9KEY", "QZ9HOST", "QZ9PATH", "QZ9TAIL", "QZ9VALUE"].map((marker) => marker.toLowerCase());

function markerCounts(text: string): number[] {
  const lower = text.toLowerCase();
  return MARKERS.map((marker) => lower.split(marker).length - 1);
}

interface Comparison {
  /** The first marker HEAD keeps more often than the oracle, or undefined. */
  readonly keepsMore: string | undefined;
  readonly withholdsMore: boolean;
}

function compareKept(headText: string, oracleText: string): Comparison {
  const headCounts = markerCounts(headText);
  const oracleCounts = markerCounts(oracleText);
  let keepsMore: string | undefined;
  let withholdsMore = headText !== oracleText && headText.length < oracleText.length;
  for (let index = 0; index < MARKERS.length; index += 1) {
    if (keepsMore === undefined && headCounts[index]! > oracleCounts[index]!) keepsMore = MARKERS[index]!.toUpperCase();
    if (headCounts[index]! < oracleCounts[index]!) withholdsMore = true;
  }
  return { keepsMore, withholdsMore };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Generator.

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Random = () => number;
function pick<T>(random: Random, items: readonly T[]): T { return items[Math.floor(random() * items.length)]!; }
const between = (random: Random, low: number, high: number): number => low + Math.floor(random() * (high - low + 1));

const SCHEME_WORDS = ["Bearer", "bearer", "BEARER", "Basic", "basic", "Authorization: Bearer", "Authorization: Basic", "Bea\x01rer", "Bearer\x01", "Bearer\x1b[0m", "Ba\x1b[1msic"];
const USERINFO_SCHEME_WORDS = ["Bearer", "bearer", "BEARER", "Basic", "basic"];
const KEY_PATTERNS = ["token=", "token:", "password:", "api_key=", "secret=", "session=", "x-api-key:", "passwd=", "pass\x1b[1mword=", "to\x01ken="];
const C0 = ["\x01", "\x02", "\x07", "\x08", "\x0b", "\x0c", "\x1f", "\x7f"];
const BLANKS = [" ", "  ", "\t", "%20", ":", "=", "\u0085", "ㅤ", "\\n", "\\t", "\\r\\n"];
const ESCAPES = ["n", "r", "t"];
const SEQUENCES = [
  "\x1b]0;QZ9OSC\x07", "\x1b]0;QZ9OSC", "\x1b]0;QZ9OSC\x1b\\", "\x1b]0;QZ9OSC\x9c", "\x1b[1;QZ9CSI", "\x1b[31m", "\x9b0m", "\x1bPQZ9DCS\x07", "\x1bP QZ9DCS", "\x1b_QZ9DCS\x1b\\", "\x1b[", "\x1b",
];
const CLOSERS = ["\x07", "\x1b\\", "\x9c", "\"", "'", ")", "]", "}", ",", ";", "\n", "\r\n"];
const WORDS = ["QZ9TOKEN", "QZ9KEY", "tail", "more text", "x", "hello", ""];
/** A backslash written raw, and in every encoding the redactor decodes. */
const BACKSLASH_ENCODINGS = ["\\", "&bsol;", "&#92;", "&#x5c;", "\\x5c", "\\u005c", "%5C", "%255C", "%25255C"];
const URL_SCHEMES = ["http", "https", "wss", "ftp", "foo", "HTTPS"];
const URL_HOSTS = ["h", "host", "example.com", "qz9host.example", "127.0.0.1:8080", "[::1]"];
const URL_PATHS = ["/p", "/qz9path", "", "/a/b?x=1", "#f", "/p?token=QZ9TOKEN", "/"];
const FILLER = ["lorem ", "ipsum ", "dolor ", "sit ", "amet ", "filler ", "words ", "and ", "more "];
/** Records that end where a value is still to come (at every module), and the values that follow them. */
const OPENERS = ["password:", "Authorization: Bearer", "Authorization: Basic", "token=", "api_key=", "x-api-key:", "Bearer"];
const VALUES = ["QZ9TOKEN", "QZ9VALUE", "QZ9TOKEN tail", "x QZ9VALUE", "QZ9TOKEN QZ9VALUE"];
const LEVELS = ["log", "error", "warning", "info", "debug"];

function backslashes(random: Random): string {
  const roll = random();
  const count = roll < 0.6 ? between(random, 1, 4) : roll < 0.9 ? between(random, 1, 20) : pick(random, [16, 17, 18, 19, 20]);
  return (random() < 0.45 ? "\\" : pick(random, BACKSLASH_ENCODINGS)).repeat(count);
}

function userinfo(random: Random): string {
  const roll = random();
  if (roll < 0.2) return "qz9user:QZ9PASS";
  if (roll < 0.55) return `QZ9MARK.${pick(random, USERINFO_SCHEME_WORDS)}${backslashes(random)}${pick(random, ["n", "r", "t", "x", ""])}${pick(random, ["x", "", "QZ9PASS"])}`;
  if (roll < 0.65) return `QZ9MARK${backslashes(random)}x`;
  if (roll < 0.75) return `${pick(random, USERINFO_SCHEME_WORDS)}${pick(random, [":", "%20", "", "."])}QZ9PASS`;
  if (roll < 0.85) return `qz9user:${pick(random, USERINFO_SCHEME_WORDS)}${backslashes(random)}${pick(random, ESCAPES)}QZ9PASS`;
  if (roll < 0.92) return "qz9user";
  return `qz9user:${pick(random, KEY_PATTERNS.slice(0, 4))}QZ9PASS`;
}

function url(random: Random): string {
  const separator = random() < 0.9 ? "://" : ":\\/\\/";
  const info = random() < 0.9 ? `${userinfo(random)}@` : "";
  return `${pick(random, URL_SCHEMES)}${separator}${info}${pick(random, URL_HOSTS)}${pick(random, URL_PATHS)}`;
}

function backslashRun(random: Random): string {
  return backslashes(random) + pick(random, ESCAPES);
}

function piece(random: Random): string {
  const roll = random();
  if (roll < 0.14) return pick(random, SCHEME_WORDS);
  if (roll < 0.22) return pick(random, KEY_PATTERNS);
  if (roll < 0.3) return pick(random, C0);
  if (roll < 0.42) return pick(random, BLANKS);
  if (roll < 0.58) return backslashRun(random);
  if (roll < 0.7) return pick(random, SEQUENCES);
  if (roll < 0.76) return pick(random, CLOSERS);
  if (roll < 0.86) return url(random);
  return pick(random, WORDS);
}

function mixedRecord(random: Random): string {
  const count = between(random, 2, 7);
  let text = random() < 0.2 ? "x " : "";
  if (random() < 0.4) text += pick(random, SCHEME_WORDS) + pick(random, C0) + pick(random, BLANKS) + backslashRun(random) + pick(random, SEQUENCES) + pick(random, WORDS);
  else if (random() < 0.4) text += pick(random, [...SCHEME_WORDS, ...KEY_PATTERNS]) + pick(random, C0) + pick(random, BLANKS) + pick(random, SEQUENCES) + pick(random, WORDS);
  for (let index = 0; index < count; index += 1) text += piece(random);
  return text;
}

function urlRecord(random: Random): string {
  const prefix = pick(random, ["", "", "x ", "see ", "GET ", "token=", "Authorization: Bearer ", "Bearer ", "password: ", "url=", "\"", "("]);
  let text = prefix + url(random);
  if (random() < 0.3) text += pick(random, [" ", "", ",", "\""]) + piece(random);
  if (random() < 0.15) text += " " + url(random);
  return text;
}

function fill(text: string, random: Random, length: number): string {
  let out = text;
  while (out.length < length) out += pick(random, FILLER);
  return out;
}

/** A record of 4000 to 4200 characters with markers before the input bound, one around it, and an ending past it. */
function longRecord(random: Random): string {
  const target = between(random, 4000, 4200);
  let text = (random() < 0.5 ? mixedRecord(random) : urlRecord(random)) + " ";
  const middle = pick(random, [url(random), "token=QZ9TOKEN", "QZ9KEY", "password: QZ9VALUE", mixedRecord(random), "Bearer QZ9TOKEN"]);
  text = fill(text, random, 4096 + between(random, -60, 60) - middle.length) + middle + " ";
  const ending = pick(random, ["password:", "Authorization: Bearer", "zz bearer\\\\n", "QZ9TAIL", "token=QZ9TOKEN", url(random), `zz bearer${"\\".repeat(between(random, 2, 20))}${pick(random, ESCAPES)}`]);
  return fill(text, random, target - ending.length) + ending;
}

/** The known inputs, read first: a credential cut that lands inside the authority of an absolute URL. */
const FIXED_RECORDS = [
  "https://qz9mark.Bearer&bsol;&bsol;nx@h/p",
  "http://QZ9MARK.Bearer\\\\nx@h/p",
  "wss://QZ9MARK.Basic&#92;&#92;nx@h/p",
  "ftp://QZ9MARK.bearer%5C%5Cnx@h/p",
  "foo://QZ9MARK.BEARER\\x5c\\x5c\\x5ctx@h/p",
  "https://qz9user:QZ9PASS@host/p",
];

function record(random: Random): string {
  const roll = random();
  if (roll < 0.015) return longRecord(random);
  if (roll < 0.4) return urlRecord(random);
  return mixedRecord(random);
}

type Call = readonly [type: string, text: string, now: number];

const bearerRun = (random: Random): string =>
  `${pick(random, ["zz bearer", "zz Bearer", "x BEARER", "zz basic"])}${"\\".repeat(between(random, 2, 20))}${pick(random, ESCAPES)}`;

/** One level awaits; then 33 or more distinct levels each await a value, all inside the window; then the value comes on the first level. */
function evictionSequence(random: Random): Call[] {
  const first = pick(random, LEVELS);
  const levels = between(random, 33, 44);
  const extras = between(random, 0, 4);
  const step = Math.max(1, Math.floor(950 / (levels + extras + 2)));
  let now = between(random, 0, 5000);
  const calls: Call[] = [[first, pick(random, ["password:", "Authorization: Bearer", ...OPENERS]), now]];
  const middle: [string, string][] = [];
  for (let index = 0; index < levels; index += 1) {
    const roll = random();
    const text = roll < 0.8 ? bearerRun(random) : roll < 0.92 ? pick(random, OPENERS) : mixedRecord(random);
    middle.push([`t${index}`, text]);
  }
  for (let index = 0; index < extras; index += 1) {
    const at = between(random, 0, middle.length);
    // Another call on an earlier level (refreshes it), or rarely on the first level (consumes its wait).
    middle.splice(at, 0, random() < 0.1 ? [first, mixedRecord(random)] : [`t${between(random, 0, levels - 1)}`, bearerRun(random)]);
  }
  for (const [type, text] of middle) {
    now += between(random, 1, step);
    calls.push([type, text, now]);
  }
  now += between(random, 1, step);
  calls.push([first, pick(random, VALUES), now]);
  if (random() < 0.3) {
    now += between(random, 0, 600);
    calls.push([pick(random, [first, ...LEVELS]), pick(random, VALUES), now]);
  }
  return calls;
}

function shortSequence(random: Random): Call[] {
  const count = between(random, 2, 8);
  const levels = LEVELS.slice(0, between(random, 1, 3));
  let now = between(random, 0, 5000);
  const calls: Call[] = [];
  for (let index = 0; index < count; index += 1) {
    const roll = random();
    const text = roll < 0.3 ? pick(random, OPENERS) : roll < 0.6 ? pick(random, VALUES) : roll < 0.7 ? bearerRun(random) : record(random);
    calls.push([pick(random, levels), text, now]);
    now += random() < 0.1 ? between(random, 1001, 1500) : between(random, 0, 600);
  }
  return calls;
}

function knownEviction(opener: string, run: string): Call[] {
  const calls: Call[] = [["log", opener, 0]];
  for (let index = 0; index < 33; index += 1) calls.push([`t${index}`, run, index + 1]);
  calls.push(["log", "QZ9TOKEN", 40]);
  return calls;
}

/** The known inputs, read first: an earlier level's pending wait evicted by 33 later levels. */
const FIXED_SEQUENCES: Call[][] = [
  knownEviction("password:", "zz bearer\\\\n"),
  knownEviction("Authorization: Bearer", `zz bearer${"\\".repeat(7)}t`),
];

function sequence(random: Random): Call[] {
  return random() < 0.12 ? evictionSequence(random) : shortSequence(random);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Checks.

/** Shrinks a counterexample by dropping pieces of the text while it still fails. */
function minimise(text: string, fails: (value: string) => boolean): string {
  let current = text;
  for (let size = Math.max(1, current.length >> 1); size >= 1; size = size >> 1) {
    for (let at = 0; at + size <= current.length;) {
      const shorter = current.slice(0, at) + current.slice(at + size);
      if (fails(shorter)) current = shorter; else at += size;
    }
  }
  return current;
}

/**
 * Shrinks a list of calls by dropping runs of calls, then by replacing each call's text with one canonical record that awaits a value, then by shrinking the
 * texts (all of them in a short list; in a long one only the calls of a level that occurs more than once), while it still fails. The times stay as generated.
 */
function minimiseCalls(calls: readonly Call[], fails: (value: readonly Call[]) => boolean): Call[] {
  let current = [...calls];
  for (let size = Math.max(1, current.length >> 1); size >= 1; size = size >> 1) {
    for (let at = 0; at + size <= current.length;) {
      const shorter = [...current.slice(0, at), ...current.slice(at + size)];
      if (fails(shorter)) current = shorter; else at += size;
    }
  }
  const replace = (index: number, text: string): Call[] => current.map((call, at) => (at === index ? [call[0], text, call[2]] as const : call));
  for (let index = 0; index < current.length; index += 1) {
    const canonical = replace(index, "zz bearer\\\\n");
    if (current[index]![1] !== canonical[index]![1] && fails(canonical)) current = canonical;
  }
  const levels = new Map<string, number>();
  for (const [type] of current) levels.set(type, (levels.get(type) ?? 0) + 1);
  for (let index = 0; index < current.length; index += 1) {
    if (current.length > 8 && levels.get(current[index]![0])! < 2) continue;
    current = replace(index, minimise(current[index]![1], (value) => fails(replace(index, value))));
  }
  return current;
}

/** The class of a record-level difference: a URL with userinfo (the cut inside the authority) or anything else. */
const recordClass = (text: string): string => (/[a-z][a-z0-9+.-]*:(?:\/\/|\\\/\\\/)[^\s/?#]*@/iu.test(text) ? "userinfo-cut" : "record");

interface RecordResult {
  readonly violation: string | undefined;
  readonly keepsMoreR10: boolean;
  readonly keepsMoreBase: boolean;
  readonly withholdsMoreR10: boolean;
  readonly withholdsMoreBase: boolean;
}

function checkRecord(input: string): RecordResult {
  const mine = head.redactPageLogConsoleRecord(input);
  const round10 = r10.redactPageLogConsoleRecord(input);
  const atBase = base.redactPageLogConsoleRecord(input);
  const versusR10 = compareKept(mine.text, round10.text);
  const versusBase = compareKept(mine.text, atBase.text);
  let violation: string | undefined;
  if (versusR10.keepsMore !== undefined) violation = `${recordClass(input)}: kept ${versusR10.keepsMore} that round 10 withheld`;
  else if (round10.awaitsValue && !mine.awaitsValue) violation = "awaits-dropped: stopped awaiting a value that round 10 awaited";
  else if (versusBase.keepsMore !== undefined) violation = `${recordClass(input)}: kept ${versusBase.keepsMore} that BASE withheld`;
  return {
    violation,
    keepsMoreR10: versusR10.keepsMore !== undefined,
    keepsMoreBase: versusBase.keepsMore !== undefined,
    withholdsMoreR10: versusR10.withholdsMore,
    withholdsMoreBase: versusBase.withholdsMore,
  };
}

interface Shown { readonly text: string; readonly withheld: boolean }

function drive(module: OracleRedactor, calls: readonly Call[]): Shown[] {
  const wait: ConsoleValueWait = { consoleAwaitingValue: undefined };
  return calls.map(([type, text, now]) => {
    const { record: kept, withheld } = module.advanceConsoleValueWait(wait, type, text, now);
    return { text: withheld ? "[REDACTED]" : kept.text, withheld };
  });
}

interface SequenceResult {
  readonly violation: string | undefined;
  readonly keepsMoreR10: boolean;
  readonly keepsMoreBase: boolean;
  readonly withholdsMoreR10: boolean;
  readonly withholdsMoreBase: boolean;
  /** Calls where HEAD keeps a marker BASE withheld and round 10 kept as well (BASE over-withheld). */
  readonly baseOverWithholdRemoved: number;
}

function checkSequence(calls: readonly Call[]): SequenceResult {
  const mine = drive(head, calls);
  const round10 = drive(r10, calls);
  const atBase = drive(base, calls);
  let violation: string | undefined;
  let keepsMoreR10 = false;
  let keepsMoreBase = false;
  let withholdsMoreR10 = false;
  let withholdsMoreBase = false;
  let baseOverWithholdRemoved = 0;
  for (let index = 0; index < calls.length; index += 1) {
    const [type, text] = calls[index]!;
    const versusR10 = compareKept(mine[index]!.text, round10[index]!.text);
    const versusBase = compareKept(mine[index]!.text, atBase[index]!.text);
    withholdsMoreR10 ||= versusR10.withholdsMore;
    withholdsMoreBase ||= versusBase.withholdsMore;
    if (versusR10.keepsMore !== undefined) {
      keepsMoreR10 = true;
      if (violation === undefined) {
        let kind: string;
        if (round10[index]!.withheld && !mine[index]!.withheld) {
          const others = new Set(calls.slice(0, index).map(([level]) => level).filter((level) => level !== type));
          kind = others.size >= 32 ? "eviction" : "wait";
        } else kind = recordClass(text);
        violation = `${kind}: kept ${versusR10.keepsMore} that round 10 withheld (sequence)`;
      }
    }
    if (versusBase.keepsMore !== undefined) {
      // HEAD may keep more than BASE only where round 10 kept the marker too.
      const headCounts = markerCounts(mine[index]!.text);
      const round10Counts = markerCounts(round10[index]!.text);
      if (MARKERS.every((_, at) => headCounts[at]! <= round10Counts[at]!)) baseOverWithholdRemoved += 1;
      else {
        keepsMoreBase = true;
        violation ??= `${recordClass(text)}: kept ${versusBase.keepsMore} that BASE and round 10 withheld (sequence)`;
      }
    }
  }
  return { violation, keepsMoreR10, keepsMoreBase, withholdsMoreR10, withholdsMoreBase, baseOverWithholdRemoved };
}

const show = (calls: readonly Call[]): string => JSON.stringify(calls);
/** Hands the event loop back now and then, so the test runner's worker can answer its RPC calls during a long run. */
const yieldToRunner = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("round 12c (r19): HEAD never keeps a marker that round 10 or BASE withheld (kept-text differential fuzz)", () => {
  it(`${RECORD_CASES} single records, seed ${SEED}`, async () => {
    const random = mulberry32(SEED);
    const found: string[] = [];
    const kinds = new Set<string>();
    let keepsMoreR10 = 0;
    let keepsMoreBase = 0;
    let withholdsMoreR10 = 0;
    let withholdsMoreBase = 0;
    for (let index = 0; index < RECORD_CASES; index += 1) {
      if (index % 500 === 0) await yieldToRunner();
      const input = index < FIXED_RECORDS.length ? FIXED_RECORDS[index]! : record(random);
      const result = checkRecord(input);
      if (result.keepsMoreR10) keepsMoreR10 += 1;
      if (result.keepsMoreBase) keepsMoreBase += 1;
      if (result.withholdsMoreR10) withholdsMoreR10 += 1;
      if (result.withholdsMoreBase) withholdsMoreBase += 1;
      const problem = result.violation;
      // Up to five examples: the first of each class, and repeats while room is left for one more class.
      const kind = problem?.slice(0, problem.indexOf(":"));
      if (problem !== undefined && kind !== undefined && (kinds.has(kind) ? found.length < MAX_EXAMPLES - 1 : found.length < MAX_EXAMPLES)) {
        kinds.add(kind);
        const small = minimise(input, (value) => checkRecord(value).violation === problem);
        found.push(`${problem}: ${JSON.stringify(small)}`);
      }
    }
    process.stdout.write(
      `r19 fuzz records: ${RECORD_CASES} cases, seed ${SEED}, HEAD-keeps-more r10=${keepsMoreR10} base=${keepsMoreBase}, ` +
        `HEAD-withholds-more r10=${withholdsMoreR10} base=${withholdsMoreBase}, base-over-withhold-removed=0\n`,
    );
    for (const example of found) process.stdout.write(`  ${example}\n`);
    expect(found).toEqual([]);
    expect(keepsMoreR10).toBe(0);
    expect(keepsMoreBase).toBe(0);
  }, 600_000);

  it(`${SEQUENCE_CASES} console call sequences, seed ${SEED}`, async () => {
    const random = mulberry32((SEED ^ 0x5eed19) >>> 0);
    const found: string[] = [];
    const kinds = new Set<string>();
    let keepsMoreR10 = 0;
    let keepsMoreBase = 0;
    let withholdsMoreR10 = 0;
    let withholdsMoreBase = 0;
    let baseOverWithholdRemoved = 0;
    let calls = 0;
    for (let index = 0; index < SEQUENCE_CASES; index += 1) {
      if (index % 100 === 0) await yieldToRunner();
      const input = index < FIXED_SEQUENCES.length ? FIXED_SEQUENCES[index]! : sequence(random);
      calls += input.length;
      const result = checkSequence(input);
      if (result.keepsMoreR10) keepsMoreR10 += 1;
      if (result.keepsMoreBase) keepsMoreBase += 1;
      if (result.withholdsMoreR10) withholdsMoreR10 += 1;
      if (result.withholdsMoreBase) withholdsMoreBase += 1;
      baseOverWithholdRemoved += result.baseOverWithholdRemoved;
      const problem = result.violation;
      // Up to five examples: the first of each class, and repeats while room is left for one more class.
      const kind = problem?.slice(0, problem.indexOf(":"));
      if (problem !== undefined && kind !== undefined && (kinds.has(kind) ? found.length < MAX_EXAMPLES - 1 : found.length < MAX_EXAMPLES)) {
        kinds.add(kind);
        const small = minimiseCalls(input, (value) => checkSequence(value).violation === problem);
        found.push(`${problem}: ${show(small)}`);
      }
    }
    process.stdout.write(
      `r19 fuzz sequences: ${SEQUENCE_CASES} cases (${calls} calls), seed ${SEED}, HEAD-keeps-more r10=${keepsMoreR10} base=${keepsMoreBase}, ` +
        `HEAD-withholds-more r10=${withholdsMoreR10} base=${withholdsMoreBase}, base-over-withhold-removed=${baseOverWithholdRemoved}\n`,
    );
    for (const example of found) process.stdout.write(`  ${example}\n`);
    expect(found).toEqual([]);
    expect(keepsMoreR10).toBe(0);
    expect(keepsMoreBase).toBe(0);
  }, 600_000);
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// Round 12d (r20), URLPATH-1: URL-path shapes.

/**
 * Round 12d (r20), URLPATH-1: a credential cut that lands inside a URL path in front of dot segments. Projecting the prefix in front of the cut is not a subset of
 * projecting the whole URL (`/KEEP/basic` keeps `KEEP`, `/KEEP/basic/../../../v` does not), so HEAD's kept text is held to the pinned round 10 redactor by words
 * as well as by marker counts: every word of HEAD's kept text is a prefix of a word of round 10's kept text, and no `QZ9...` marker is kept more often. It is
 * held to BASE (the round 12 W3c head 5cea7138, `test/fixtures/page-logs-r20-base-source.json`) by marker counts; BASE keeps more words than round 10 on this
 * class, so the words HEAD keeps beyond BASE are counted and reported, not failed.
 *
 * The generator writes absolute URLs with three or more slashes or backslashes after the scheme, mixed `/` and `\` separators, a backslash in the authority,
 * dot segments in every spelling (`.`, `..`, `%2e`, `%2E.`, `.%2e`, `%2e%2e`, `%252e`, ...) before and after a cut (Bearer or Basic and a run of two to four
 * backslashes and n, r or t; Basic, `\u009d` and a later `\u009c`; `token=`; `password=`), synthetic markers in the segments, and sometimes text around the
 * URL. It has its own generator so the round 12c stream above is unchanged. The seed is fixed; `OMEGA_R20_FUZZ_SEED` and `OMEGA_R20_FUZZ_CASES` change it.
 */
const R20_SEED = Number(process.env.OMEGA_R20_FUZZ_SEED ?? 20261127);
const R20_CASES = Math.max(1, Number(process.env.OMEGA_R20_FUZZ_CASES ?? 50_000));
const R20_BASE_SHA256 = "fc60b375b81e812aab06adfe309e72f66660f2d678f7c5d9b546f3537876d881";

let base20: OracleRedactor;
beforeAll(async () => {
  const loaded = await loadPageLogsSource("r20base", pinnedSource("page-logs-r20-base-source.json", R20_BASE_SHA256));
  disposers.push(loaded.dispose);
  base20 = loaded.module;
}, 600_000);

const R20_WITHHOLDING = /\[REDACTED(?:-URL)?\]|\[omega truncated \d+ chars\]/gu;
/** The words of a kept text: runs of URL characters other than the separators, lower-cased (the parser lower-cases a host). */
const r20KeptWords = (text: string): string[] => text.replace(R20_WITHHOLDING, " ").toLowerCase().split(/[^a-z0-9%_~+-]+/u).filter((word) => word.length > 0);
const R20_MARKER = /qz9[a-z0-9]*/gu;
const r20MarkerCounts = (text: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const match of text.toLowerCase().matchAll(R20_MARKER)) counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
  return counts;
};

/** What HEAD keeps that the oracle's kept text lacks: words that are not a prefix of one of the oracle's words, and markers kept more often. Empty when HEAD keeps a subset. */
function keptBeyond(headText: string, oracleText: string): string[] {
  const oracleWords = r20KeptWords(oracleText);
  const extra = r20KeptWords(headText).filter((word) => !oracleWords.some((oracle) => oracle.startsWith(word)));
  const oracleMarkers = r20MarkerCounts(oracleText);
  for (const [marker, count] of r20MarkerCounts(headText)) if (count > (oracleMarkers.get(marker) ?? 0)) extra.push(`${marker} x${count}`);
  return [...new Set(extra)];
}

const R20_SCHEMES = ["https", "https", "http", "HTTPS", "wss", "ws", "ftp", "foo"];
const R20_HOSTS = ["h", "a.test", "qz9host.example", "QZ9HOST.test", "127.0.0.1:8080", "a.test:8443", "[::1]"];
const R20_USERINFO = ["", "", "", "", "qz9user:QZ9PASS@", "qz9user@", "u:p@", "QZ9USER:x@"];
const R20_WORDS = ["KEEP", "QZ9PATH", "QZ9PATH", "QZ9MARK", "zz", "a", "b", "v", "x", "qz9path.js", "QZ9PATH-QZ9MARK", "q%20z"];
const R20_DOTS = [".", "..", "..", "%2e", "%2E", "%2e%2e", "%2E%2E", "%2E.", ".%2e", ".%2E", "%2e.", "%252e", "%252e%252e", "%2e%252e", ".%252e", "%252E."];
const R20_CUT_WORDS = ["Bearer", "bearer", "BEARER", "Basic", "basic"];
const R20_TAILS = ["", "", "", "/x", "/QZ9PATH", "?q=QZ9MARK", "#QZ9MARK", "/v?x=1", "\\x", "/"];
const R20_PREFIXES = ["", "", "", "see ", "GET ", "url=", "\"", "(", "QZ9MARK ", "x "];
const R20_SUFFIXES = ["", "", "", " 200", " tail", "\" QZ9MARK", ") x", ", more", " QZ9MARK"];

/** The slashes after the scheme: two to five, at least three in most cases, each a slash or a backslash. */
function r20Slashes(random: Random): string {
  const count = random() < 0.25 ? 2 : between(random, 3, 5);
  const mixed = random() < 0.5;
  let out = "";
  for (let index = 0; index < count; index += 1) out += mixed && random() < 0.4 ? "\\" : "/";
  return out;
}

/** The authority: userinfo, a host, and sometimes a backslash inside it (which ends the authority of a special scheme). */
function r20Authority(random: Random): string {
  const host = `${pick(random, R20_USERINFO)}${pick(random, R20_HOSTS)}`;
  const roll = random();
  if (roll < 0.1) return `${host}\\QZ9HOST`;
  if (roll < 0.15) return `qz9user\\QZ9PASS@${pick(random, R20_HOSTS)}`;
  if (roll < 0.2) return `QZ9USER\\@${pick(random, R20_HOSTS)}`;
  return host;
}

/** A dot segment in some spelling. */
function r20Dot(random: Random): string { return pick(random, R20_DOTS); }

interface R20Cut { readonly segment: string; readonly closer: boolean }

/** The segment that holds the cut. A marked reading (Basic and `\u009d`) asks for a `\u009c` later in the path. */
function r20Cut(random: Random): R20Cut {
  const before = random() < 0.4 ? pick(random, ["KEEP", "QZ9MARK", "zz", "QZ9PATH."]) : "";
  const after = random() < 0.6 ? pick(random, ["zz", "QZ9PASS", "x", "", "QZ9MARK"]) : "";
  const roll = random();
  if (roll < 0.55) return { segment: `${before}${pick(random, R20_CUT_WORDS)}${"\\".repeat(between(random, 2, 4))}${pick(random, ESCAPES)}${after}`, closer: false };
  if (roll < 0.8) return { segment: `${before}${pick(random, ["Basic", "basic", "bearer", "Bearer"])}\u009d${after}`, closer: random() < 0.9 };
  if (roll < 0.9) return { segment: `${before}token=${after}`, closer: false };
  return { segment: `${before}password=${after}`, closer: false };
}

/** An absolute URL with dot segments around a credential cut in its path. */
function r20Url(random: Random): string {
  const segments: string[] = [];
  const leading = between(random, 0, 3);
  for (let index = 0; index < leading; index += 1) segments.push(random() < 0.3 ? r20Dot(random) : pick(random, R20_WORDS));
  const cut = r20Cut(random);
  segments.push(cut.segment);
  const middle = between(random, 0, 3);
  for (let index = 0; index < middle; index += 1) segments.push(pick(random, R20_WORDS));
  const dots = random() < 0.85 ? between(random, 1, 7) : 0;
  for (let index = 0; index < dots; index += 1) segments.push(r20Dot(random));
  if (cut.closer) segments.push(`\u009c${pick(random, ["v", "x", "QZ9PATH", ""])}`);
  else if (random() < 0.6) segments.push(pick(random, R20_WORDS));
  if (random() < 0.15) segments.splice(between(random, 0, segments.length), 0, r20Dot(random));
  const mixed = random() < 0.4;
  let path = "";
  for (const segment of segments) path += (mixed && random() < 0.4 ? "\\" : "/") + segment;
  return `${pick(random, R20_SCHEMES)}:${r20Slashes(random)}${r20Authority(random)}${path}${pick(random, R20_TAILS)}`;
}

function r20Record(random: Random): string {
  const roll = random();
  if (roll < 0.7) return r20Url(random);
  if (roll < 0.9) return `${pick(random, R20_PREFIXES)}${r20Url(random)}${pick(random, R20_SUFFIXES)}`;
  // Text around the URL, and sometimes a second URL.
  let text = "";
  const words = between(random, 1, 4);
  for (let index = 0; index < words; index += 1) text += pick(random, FILLER);
  text += r20Url(random);
  if (random() < 0.5) text += ` ${pick(random, FILLER)}${random() < 0.5 ? r20Url(random) : pick(random, WORDS)}`;
  return text;
}

/** The known inputs, read first: the URLPATH-1 reports and their encoded spellings. */
const R20_FIXED_RECORDS = [
  "https://a.test/KEEP/basic\u009d/../../../\u009cv",
  "https://h/KEEP/Bearer\\\\nzz/../../../../x",
  "https://h/QZ9PATH/Bearer\\\\nzz/%2e%2e/%2e%2e/%2e%2e/%2e%2e/x",
  "https:///h/QZ9PATH/Bearer\\\\\\tzz\\..\\..\\..\\..\\x",
  "https://h\\QZ9HOST/Basic\\\\\\\\rzz/.%2e/%2E./x",
  "https://a.test/QZ9PATH/Basic\u009d/%252e%252e/%2e%252e/\u009cv",
];

interface R20Result {
  readonly violation: string | undefined;
  readonly detail: string;
  readonly keepsMoreR10: boolean;
  readonly keepsMoreBaseMarkers: boolean;
  readonly keepsMoreBaseWords: boolean;
}

function r20Check(input: string): R20Result {
  const mine = head.redactPageLogConsoleRecord(input);
  const round10 = r10.redactPageLogConsoleRecord(input);
  const atBase = base20.redactPageLogConsoleRecord(input);
  const markersR10 = compareKept(mine.text, round10.text).keepsMore;
  const wordsR10 = keptBeyond(mine.text, round10.text);
  const markersBase = compareKept(mine.text, atBase.text).keepsMore;
  const wordsBase = keptBeyond(mine.text, atBase.text);
  let violation: string | undefined;
  if (markersR10 !== undefined) violation = `r10-markers: kept ${markersR10} more often than round 10`;
  else if (wordsR10.length > 0) violation = "r10-words: kept words round 10's kept text lacks";
  else if (markersBase !== undefined) violation = `base-markers: kept ${markersBase} more often than BASE`;
  else if (round10.awaitsValue && !mine.awaitsValue) violation = "awaits-dropped: stopped awaiting a value that round 10 awaited";
  const detail = `HEAD ${JSON.stringify(mine.text)}, r10 ${JSON.stringify(round10.text)}, BASE ${JSON.stringify(atBase.text)}, beyond r10 ${JSON.stringify(wordsR10)}`;
  return {
    violation,
    detail,
    keepsMoreR10: markersR10 !== undefined || wordsR10.length > 0,
    keepsMoreBaseMarkers: markersBase !== undefined,
    keepsMoreBaseWords: wordsBase.length > 0,
  };
}

describe("round 12d (r20) URL-path shapes: HEAD keeps no word round 10 dropped and no marker round 10 or BASE withheld (URLPATH-1)", () => {
  it("the comparators bite on the URLPATH-1 reports at BASE", () => {
    const input = "https://h/KEEP/Bearer\\\\nzz/../../../../x";
    expect(keptBeyond(base20.redactPageLogConsoleRecord(input).text, r10.redactPageLogConsoleRecord(input).text)).toEqual(["keep", "bearer", "n"]);
    expect(compareKept("https://h/QZ9PATH/x QZ9PATH", "https://h/QZ9PATH").keepsMore).toBe("QZ9PATH");
    expect(keptBeyond("https://h/[REDACTED]", "https://h/x")).toEqual([]);
  });

  it(`${R20_CASES} URL-path records, seed ${R20_SEED}`, async () => {
    const random = mulberry32(R20_SEED);
    const found: string[] = [];
    const kinds = new Set<string>();
    let keepsMoreR10 = 0;
    let keepsMoreBaseMarkers = 0;
    let keepsMoreBaseWords = 0;
    let awaitsDropped = 0;
    for (let index = 0; index < R20_CASES; index += 1) {
      if (index % 500 === 0) await yieldToRunner();
      const input = index < R20_FIXED_RECORDS.length ? R20_FIXED_RECORDS[index]! : r20Record(random);
      const result = r20Check(input);
      if (result.keepsMoreR10) keepsMoreR10 += 1;
      if (result.keepsMoreBaseMarkers) keepsMoreBaseMarkers += 1;
      if (result.keepsMoreBaseWords) keepsMoreBaseWords += 1;
      if (result.violation?.startsWith("awaits-dropped") === true) awaitsDropped += 1;
      const problem = result.violation;
      // Up to five examples: the first of each class, and repeats while room is left for one more class.
      const kind = problem?.slice(0, problem.indexOf(":"));
      if (problem !== undefined && kind !== undefined && (kinds.has(kind) ? found.length < MAX_EXAMPLES - 1 : found.length < MAX_EXAMPLES)) {
        kinds.add(kind);
        const small = minimise(input, (value) => r20Check(value).violation === problem);
        found.push(`${problem}: ${JSON.stringify(small)} (${r20Check(small).detail})`);
      }
    }
    process.stdout.write(
      `r20 fuzz: ${R20_CASES} cases, seed ${R20_SEED}, HEAD-keeps-more r10=${keepsMoreR10} base=${keepsMoreBaseMarkers}, ` +
        `HEAD-keeps-more-words base=${keepsMoreBaseWords}, awaits-dropped r10=${awaitsDropped}\n`,
    );
    for (const example of found) process.stdout.write(`  ${example}\n`);
    expect(found).toEqual([]);
    expect(keepsMoreR10).toBe(0);
    expect(keepsMoreBaseMarkers).toBe(0);
  }, 600_000);
});
