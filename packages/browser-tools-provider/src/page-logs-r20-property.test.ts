import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as headModule from "./page-logs.js";
import { loadPageLogsSource, loadPinnedOracle, type OracleRedactor, pinnedSource } from "./page-logs-r19-oracles.test-support.js";

/**
 * Round 12d (r20), URLPATH-1 property: for generated absolute URLs with a credential word placed at every segment position of the path, the text HEAD keeps
 * never holds a URL path segment, host label or synthetic `QZ9...` marker that the pinned round 10 redactor's kept text lacks (the keptBeyond comparator of
 * page-logs-r20.test.ts, copied here). The same sweep is run against BASE (the round 12 W3c head 5cea7138, `test/fixtures/page-logs-r20-base-source.json`,
 * sha256 checked on load), where a cut in front of dot segments keeps path text round 10's projection popped: the second check asserts that BASE fails the
 * property, so the property bites.
 *
 * The generator covers http, https and wss; userinfo; one to four slashes or backslashes after the scheme; a backslash inside the authority; host labels;
 * ports; path segments of words, dot segments in every spelling (`.`, `..`, `%2e`, `%2E`, `%2e%2e`, `.%2e`, `%2E.`, `%252e`, `%252e%252e`), encoded `/` and
 * `\`, separated by `/` or `\`; C0 controls or closing punctuation right after the path; queries and fragments; and the URL inside surrounding text. The credential is `Bearer` or `Basic` and a run of two to four
 * literal backslashes before `n`, `r` or `t`; `Basic` or `bearer` and a C1 string control (`\u009d`) closed later by `\u009c` (a marked reading);
 * `token=`; `password=`; or `Authorization: Bearer `. The seed is fixed; `OMEGA_R20_PROPERTY_SEED` and `OMEGA_R20_PROPERTY_CASES` (the number of generated
 * URLs) change it for another run. Synthetic markers only.
 */
const SEED = Number(process.env.OMEGA_R20_PROPERTY_SEED ?? 20261126);
const URLS = Math.max(1, Number(process.env.OMEGA_R20_PROPERTY_CASES ?? 30_000));
const MAX_EXAMPLES = 5;
const BASE_SHA256 = "fc60b375b81e812aab06adfe309e72f66660f2d678f7c5d9b546f3537876d881";

const head: OracleRedactor = headModule;
let r10: OracleRedactor;
let base: OracleRedactor;
const disposers: (() => void)[] = [];
beforeAll(async () => {
  const loadedR10 = await loadPinnedOracle("r10");
  disposers.push(loadedR10.dispose);
  const loadedBase = await loadPageLogsSource("r20base", pinnedSource("page-logs-r20-base-source.json", BASE_SHA256));
  disposers.push(loadedBase.dispose);
  r10 = loadedR10.module;
  base = loadedBase.module;
}, 600_000);
afterAll(() => {
  for (const dispose of disposers) dispose();
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------
// The comparator (the same as page-logs-r20.test.ts).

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

const SCHEMES = ["http", "https", "wss"];
const DOT_SEGMENTS = [".", "..", "%2e", "%2E", "%2e%2e", ".%2e", "%2E.", "%252e", "%252e%252e", "%2E%2E", "%2e.", ".%2E", "%252E", "%252e.", ".%252e"];
const ENCODED_SEPARATORS = ["%2F", "%5C", "%2f", "%5c", "..%2F..", "%2e%2e%5C", "QZ9PATH%2F..", "%2e%2e%2F%2e%2e"];
const RUN_SCHEMES = ["Bearer", "Basic", "bearer", "basic", "BEARER"];
const MARKED_SCHEMES = ["Basic", "bearer", "basic", "Bearer"];
const ESCAPES = ["n", "r", "t"];
const VALUES = ["zz", "QZ9TOKEN", "", "x", "QZ9VALUE"];

function separator(random: Random): string {
  return random() < 0.7 ? "/" : "\\";
}

function host(random: Random): string {
  const labels = between(random, 1, 3);
  const parts: string[] = [];
  for (let index = 0; index < labels; index += 1) parts.push(random() < 0.6 ? `QZ9HOST${between(random, 1, 9)}` : pick(random, ["a", "test", "example"]));
  let text = parts.join(".");
  if (random() < 0.12) {
    // A backslash inside the authority: a special-scheme parser reads it as the end of the authority.
    const at = between(random, 1, text.length);
    text = `${text.slice(0, at)}\\${text.slice(at)}`;
  }
  return text;
}

function segment(random: Random, counter: { next: number }): string {
  const roll = random();
  if (roll < 0.42) return `QZ9PATH${(counter.next += 1)}`;
  if (roll < 0.88) return pick(random, DOT_SEGMENTS);
  return pick(random, ENCODED_SEPARATORS);
}

interface Template {
  readonly prefix: string;
  readonly authority: string;
  readonly segments: readonly string[];
  readonly separators: readonly string[];
  readonly tail: string;
  readonly suffix: string;
  /** C0 controls or closing punctuation right after the path (the projection trims both from the end of a URL). */
  readonly trailer: string;
}

function template(random: Random): Template {
  const slashes = Array.from({ length: between(random, 1, 4) }, () => (random() < 0.75 ? "/" : "\\")).join("");
  const info = random() < 0.2 ? "QZ9USER:QZ9PASS@" : "";
  const port = random() < 0.2 ? `:${pick(random, ["8443", "80", "443", "1"])}` : "";
  const authority = `${pick(random, SCHEMES)}:${slashes}${info}${host(random)}${port}`;
  const counter = { next: 0 };
  const count = between(random, 0, 5);
  const segments = Array.from({ length: count }, () => segment(random, counter));
  // One separator in front of each segment slot (a credential segment may be inserted at any slot, so one more than the segments).
  const separators = Array.from({ length: count + 2 }, () => separator(random));
  let tail = "";
  if (random() < 0.25) tail += `?${pick(random, ["q=QZ9QUERY", "a=1&b=QZ9QUERY", "x"])}`;
  if (random() < 0.15) tail += `#${pick(random, ["QZ9FRAG", "f"])}`;
  const wrap = random();
  const [prefix, suffix] =
    wrap < 0.4 ? ["", ""] : wrap < 0.55 ? ["GET ", pick(random, ["", " HTTP/1.1"])] : wrap < 0.67 ? ["\"", "\""] : wrap < 0.75 ? ["'", "' failed"] : wrap < 0.85 ? ["{\"url\":\"", "\"}"]
      : wrap < 0.93 ? ["see (", ")"] : ["at ", pick(random, [".", ",", "];", "!"])];
  const trailer = random() < 0.2 ? pick(random, ["\u0001", "\u0000", "\u0000\u0000", "\b\u0001", "\u0001)", ")", ",", "\u001f?", "\u0002\u0003"]) : "";
  return { prefix, authority, segments, separators, tail, suffix, trailer };
}

/** A credential placed as path segment `at`: the segment text and, for a marked reading, the terminator placed in front of a later segment (or a new last one). */
interface Credential {
  readonly kind: string;
  readonly text: string;
  readonly terminatorAt: number | undefined;
}

function credential(random: Random, segments: number, at: number): Credential {
  const roll = random();
  if (roll < 0.45) {
    return { kind: "run", text: `${pick(random, RUN_SCHEMES)}${"\\".repeat(between(random, 2, 4))}${pick(random, ESCAPES)}${pick(random, VALUES)}`, terminatorAt: undefined };
  }
  if (roll < 0.8) return { kind: "marked", text: `${pick(random, MARKED_SCHEMES)}\u009d${pick(random, ["", "", "QZ9OSC"])}`, terminatorAt: between(random, at, segments) };
  const form = pick(random, ["token=", "password=", "Authorization: Bearer "]);
  return { kind: form.trim(), text: `${form}${pick(random, VALUES)}`, terminatorAt: undefined };
}

/** The URL of `shape` with `cred` inserted as the path segment in front of segment `at` (at === segments.length: the last segment). */
function build(shape: Template, cred: Credential, at: number): string {
  const segments = [...shape.segments];
  segments.splice(at, 0, cred.text);
  if (cred.terminatorAt !== undefined) {
    // The terminator is in front of a later segment, after the credential segment (index terminatorAt + 1 after the insertion), or ends the path.
    const index = cred.terminatorAt + 1;
    if (index < segments.length) segments[index] = `\u009c${segments[index]}`;
    else segments.push("\u009cv");
  }
  let path = "";
  for (let index = 0; index < segments.length; index += 1) path += `${shape.separators[index] ?? "/"}${segments[index]}`;
  return `${shape.prefix}${shape.authority}${path}${shape.trailer}${shape.tail}${shape.suffix}`;
}

/** Every case of one generated URL: the credential at every segment position. */
function cases(random: Random): string[] {
  const shape = template(random);
  const out: string[] = [];
  for (let at = 0; at <= shape.segments.length; at += 1) out.push(build(shape, credential(random, shape.segments.length, at), at));
  return out;
}

/** The known inputs, read first: the examples of URLPATH-1. */
const FIXED = ["https://a.test/KEEP/basic\u009d/../../../\u009cv", "https://h/KEEP/Bearer\\\\nzz/../../../../x"];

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

/** True when a segment is `.` or `..` in any spelling: each dot written as `.` or as `%2e` in either case, with `%25` encoding the `%` once more or twice. */
function isDotSegment(segment: string): boolean {
  let text = segment.toLowerCase();
  for (let round = 0; round < 3; round += 1) text = text.replace(/%25/gu, "%");
  text = text.replace(/%2e/gu, ".");
  return text === "." || text === "..";
}

/**
 * The class of a difference: `dot-segment` when the path of a URL in the input holds a dot segment in any spelling (the URLPATH-1 class), otherwise `other`.
 * A URL is read as the redactor's projection reads it: to the first blank, quote, `<`, `>` or backtick, with trailing punctuation (`.,;:!?)]}`) and then trailing
 * C0 controls left out; its
 * path runs from the first `/` or `\` after the authority to the first `?` or `#`, and its segments are split at `/` and `\`.
 */
function differenceClass(input: string): string {
  for (const match of input.matchAll(/[A-Za-z][A-Za-z0-9+.-]*:[\\/]+[^\s"'<>`]+/gu)) {
    const url = match[0].replace(/[.,;:!?)\]}]+$/u, "").replace(/[\u0000-\u0020]+$/u, "");
    const authority = /^[A-Za-z][A-Za-z0-9+.-]*:[\\/]+[^\\/?#]*/u.exec(url)![0];
    const path = url.slice(authority.length).split(/[?#]/u)[0]!;
    if (path.split(/[\\/]/u).some(isDotSegment)) return "dot-segment";
  }
  return "other";
}

interface Example {
  readonly input: string;
  readonly kept: string;
  readonly round10: string;
  readonly beyond: readonly string[];
  readonly kind: string;
}

function beyondOf(module: OracleRedactor, input: string): string[] {
  return keptBeyond(module.redactPageLogConsoleRecord(input).text, r10.redactPageLogConsoleRecord(input).text);
}

function example(module: OracleRedactor, input: string): Example {
  const kind = differenceClass(input);
  const small = minimise(input, (value) => beyondOf(module, value).length > 0 && differenceClass(value) === kind);
  return { input: small, kept: module.redactPageLogConsoleRecord(small).text, round10: r10.redactPageLogConsoleRecord(small).text, beyond: beyondOf(module, small), kind };
}

interface Sweep {
  readonly urls: number;
  readonly cases: number;
  readonly headKeepsMore: number;
  readonly baseKeepsMore: number;
  readonly headByClass: Readonly<Record<string, number>>;
  readonly baseByClass: Readonly<Record<string, number>>;
  readonly headExamples: readonly Example[];
  readonly baseExamples: readonly Example[];
  readonly millis: number;
}

/** JSON with the C1 controls (and DEL) escaped, so a printed example can be pasted back as a literal. */
const show = (value: unknown): string => JSON.stringify(value).replace(/[\u007f-\u009f]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Hands the event loop back now and then, so the test runner's worker can answer its RPC calls during a long run. */
const yieldToRunner = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Up to five examples: the first of each class, and repeats while room is left for one more class. */
function collect(found: Example[], kinds: Set<string>, module: OracleRedactor, input: string): void {
  const kind = differenceClass(input);
  if (kinds.has(kind) ? found.length >= MAX_EXAMPLES - 1 : found.length >= MAX_EXAMPLES) return;
  kinds.add(kind);
  found.push(example(module, input));
}

let sweepRun: Promise<Sweep> | undefined;
/** The one sweep both checks read: every case is redacted by HEAD, BASE and round 10. */
function sweep(): Promise<Sweep> {
  sweepRun ??= (async () => {
    const started = Date.now();
    const random = mulberry32(SEED);
    let total = 0;
    let headKeepsMore = 0;
    let baseKeepsMore = 0;
    const headByClass: Record<string, number> = {};
    const baseByClass: Record<string, number> = {};
    const headExamples: Example[] = [];
    const baseExamples: Example[] = [];
    const headKinds = new Set<string>();
    const baseKinds = new Set<string>();
    for (let index = 0; index < URLS; index += 1) {
      if (index % 250 === 0) await yieldToRunner();
      const inputs = index < FIXED.length ? [FIXED[index]!] : cases(random);
      for (const input of inputs) {
        total += 1;
        const round10 = r10.redactPageLogConsoleRecord(input).text;
        if (keptBeyond(head.redactPageLogConsoleRecord(input).text, round10).length > 0) {
          headKeepsMore += 1;
          const kind = differenceClass(input);
          headByClass[kind] = (headByClass[kind] ?? 0) + 1;
          collect(headExamples, headKinds, head, input);
        }
        if (keptBeyond(base.redactPageLogConsoleRecord(input).text, round10).length > 0) {
          baseKeepsMore += 1;
          const kind = differenceClass(input);
          baseByClass[kind] = (baseByClass[kind] ?? 0) + 1;
          collect(baseExamples, baseKinds, base, input);
        }
      }
    }
    const result: Sweep = { urls: URLS, cases: total, headKeepsMore, baseKeepsMore, headByClass, baseByClass, headExamples, baseExamples, millis: Date.now() - started };
    process.stdout.write(
      `r20 property: ${result.urls} URLs, ${result.cases} cases, seed ${SEED}, ${result.millis} ms; ` +
        `HEAD-keeps-more-vs-r10=${headKeepsMore} ${JSON.stringify(headByClass)}, BASE-keeps-more-vs-r10=${baseKeepsMore} ${JSON.stringify(baseByClass)}\n`,
    );
    for (const found of headExamples) process.stdout.write(`  HEAD ${found.kind}: ${show(found.input)} kept ${show(found.kept)} r10 ${show(found.round10)} beyond ${show(found.beyond)}\n`);
    for (const found of baseExamples) process.stdout.write(`  BASE ${found.kind}: ${show(found.input)} kept ${show(found.kept)} r10 ${show(found.round10)} beyond ${show(found.beyond)}\n`);
    return result;
  })();
  return sweepRun;
}

describe("round 12d (r20): a credential at any path position never keeps URL text that round 10 withheld (URLPATH-1 property)", () => {
  it(`HEAD keeps a subset of round 10 for ${URLS} generated URLs, seed ${SEED}`, async () => {
    const result = await sweep();
    expect(result.cases).toBeGreaterThanOrEqual(URLS);
    expect(result.headExamples).toEqual([]);
    expect(result.headKeepsMore).toBe(0);
  }, 600_000);

  it("the property bites: BASE keeps URL text that round 10 withheld", async () => {
    const result = await sweep();
    expect(result.baseKeepsMore).toBeGreaterThan(0);
    expect(result.baseExamples.length).toBeGreaterThan(0);
  }, 600_000);
});
