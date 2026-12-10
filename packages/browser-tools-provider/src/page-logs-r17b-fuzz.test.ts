import { afterAll, describe, expect, it } from "vitest";

import { redactPageLogConsoleRecord } from "./page-logs.js";
import { loadPinnedOracle } from "./page-logs-r19-oracles.test-support.js";

/**
 * Round 11 repair (W3b), monotonicity fuzz: for random records built from credential words, controls, blanks, backslash runs, escape sequences and markers,
 * the text kept at HEAD never holds a synthetic marker that the round 10 redactor (the source in `test/fixtures/page-logs-r10-source.json`) did not keep,
 * and a record that awaited a value at round 10 still awaits. The seed is fixed; `OMEGA_R17B_FUZZ_SEED` and `OMEGA_R17B_FUZZ_CASES` change it for another run.
 */
// Round 12: the round 11 repair (BASE, f96e8c66) is a second oracle, stored in `test/fixtures/page-logs-r11-source.json`.
// Round 12c: both oracles are pinned. Each source and the helpers it imports are loaded from fixtures whose sha256 is checked (page-logs-r19-oracles.test-support.ts),
// so the helpers are round 10's own, never HEAD's.
const r10Oracle = await loadPinnedOracle("r10");
const r11Oracle = await loadPinnedOracle("r11");
const r10 = r10Oracle.module;
const r11 = r11Oracle.module;
afterAll(() => {
  r10Oracle.dispose();
  r11Oracle.dispose();
});

const SEED = Number(process.env.OMEGA_R17B_FUZZ_SEED ?? 20251125);
const CASES = Number(process.env.OMEGA_R17B_FUZZ_CASES ?? 24_000);
const MARKERS = ["QZ9TOKEN", "QZ9OSC", "QZ9CSI", "QZ9DCS", "QZ9KEY"];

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

const SCHEME_WORDS = ["Bearer", "bearer", "BEARER", "Basic", "Authorization: Bearer", "Authorization: Basic", "Bea\x01rer", "Bear\x1fer", "B\x07earer", "Bearer\x01", "Bearer\x1b[0m", "Ba\x1b[1msic"];
const KEY_PATTERNS = ["token=", "token:", "password:", "api_key=", "secret=", "session=", "x-api-key:", "passwd=", "pass\x1b[1mword=", "to\x01ken="];
const C0 = ["\x01", "\x02", "\x07", "\x08", "\x0b", "\x0c", "\x1f", "\x7f"];
const BLANKS = [" ", "  ", "\t", "%20", ":", "=", "\u0085", "ㅤ"];
const ESCAPES = ["n", "r", "t"];
const SEQUENCES = [
  "\x1b]0;QZ9OSC\x07", "\x1b]0;QZ9OSC", "\x1b]0;QZ9OSC\x1b\\", "\x1b]0;QZ9OSC\x9c", "\x1b[1;QZ9CSI", "\x1b[31m", "\x9b0m", "\x1bPQZ9DCS\x07", "\x1bP QZ9DCS", "\x1b_QZ9DCS\x1b\\", "\x1b[", "\x1b",
];
const CLOSERS = ["\x07", "\x1b\\", "\x9c", "\"", "'", ")", "]", "}", ",", ";", "\n", "\r\n"];
const WORDS = ["QZ9TOKEN", "QZ9KEY", "tail", "more text", "x", "hello", ""];

function pick<T>(random: () => number, items: readonly T[]): T { return items[Math.floor(random() * items.length)]!; }

function backslashRun(random: () => number): string {
  const roll = random();
  const length = roll < 0.6 ? Math.floor(random() * 6) : roll < 0.9 ? Math.floor(random() * 41) : pick(random, [16, 17, 18, 32, 33, 64, 200]);
  const escaped = random() < 0.15 ? "%5C".repeat(Math.min(length, 6)) : "\\".repeat(length);
  return escaped + pick(random, ESCAPES);
}

function piece(random: () => number): string {
  const roll = random();
  if (roll < 0.18) return pick(random, SCHEME_WORDS);
  if (roll < 0.26) return pick(random, KEY_PATTERNS);
  if (roll < 0.36) return pick(random, C0);
  if (roll < 0.5) return pick(random, BLANKS);
  if (roll < 0.68) return backslashRun(random);
  if (roll < 0.84) return pick(random, SEQUENCES);
  if (roll < 0.9) return pick(random, CLOSERS);
  return pick(random, WORDS);
}

function record(random: () => number): string {
  const count = 2 + Math.floor(random() * 9);
  let text = random() < 0.2 ? "x " : "";
  // Half of the records follow the dangerous order: word, controls and blanks, a backslash run, a sequence, a marker.
  if (random() < 0.5) text += pick(random, SCHEME_WORDS) + pick(random, C0) + pick(random, BLANKS) + backslashRun(random) + pick(random, SEQUENCES) + pick(random, WORDS);
  // Round 12: a quarter follow the order with no backslash: word or key, a C0 control, a blank, a string control, a marker.
  else if (random() < 0.5) text += pick(random, [...SCHEME_WORDS, ...KEY_PATTERNS]) + pick(random, C0) + pick(random, BLANKS) + pick(random, SEQUENCES) + pick(random, WORDS);
  for (let index = 0; index < count; index += 1) text += piece(random);
  return text;
}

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
 * Round 12c (fi-security P3 e): a run of more than 16 backslashes before `n`, `r` or `t` at the end of a record fails closed only when a scheme word or a key pattern
 * stands in front of it. The round 11 repair awaited after such a run whatever stood in front, so a record with no scheme word and no key word that round 10 does not
 * await either (`\\…\\t` alone) no longer awaits. Only that class is let through the round 11 await check; the round 10 await check and every kept-text check are whole.
 */
const NO_CONTEXT = /bearer|basic|token|secret|pass|key|session|auth|cookie|jwt|credential|pwd|pw|pin|otp|sid|sig|header|curl|scheme/iu;
const plainLetters = (input: string): string => input.replace(/\x1b\[[0-?]*[ -/]*[@-~]?|[\x00-\x1f\x7f-\x9f]/gu, "");
let longRunAwaitsDropped = 0;
function violation(input: string): string | undefined {
  const head = redactPageLogConsoleRecord(input);
  for (const [name, oracle] of [["round 10", r10], ["round 11 repair", r11]] as const) {
    const base = oracle.redactPageLogConsoleRecord(input);
    for (const marker of MARKERS) if (head.text.includes(marker) && !base.text.includes(marker)) return `kept ${marker} that ${name} withheld`;
    if (base.awaitsValue && !head.awaitsValue) {
      if (oracle === r11 && !r10.redactPageLogConsoleRecord(input).awaitsValue && !NO_CONTEXT.test(plainLetters(input)) && /\\{17}[nrt]/u.test(input)) {
        longRunAwaitsDropped += 1;
        continue;
      }
      return `stopped awaiting (${name})`;
    }
  }
  return undefined;
}

describe("round 11 repair: HEAD never keeps a marker that round 10 withheld (fuzz)", () => {
  it(`${CASES} records, seed ${SEED}`, async () => {
    const random = mulberry32(SEED);
    const found: string[] = [];
    let withheldMore = 0;
    for (let index = 0; index < CASES; index += 1) {
      // Round 12c: hand the event loop back now and then, so a long run on a loaded machine does not time out the test runner's worker calls.
      if (index % 500 === 499) await new Promise<void>((resolve) => setImmediate(resolve));
      const input = record(random);
      const problem = violation(input);
      if (problem !== undefined) {
        const small = minimise(input, (value) => violation(value) === problem);
        found.push(`${problem}: ${JSON.stringify(small)}`);
        if (found.length >= 5) break;
      } else if (redactPageLogConsoleRecord(input).text !== r10.redactPageLogConsoleRecord(input).text) withheldMore += 1;
    }
    process.stdout.write(`r17b fuzz: ${CASES} records, seed ${SEED}, ${found.length} violations, ${withheldMore} records kept less than round 10, ${longRunAwaitsDropped} round 11 awaits after a long run with no scheme or key word dropped (P3 e)\n`);
    expect(found).toEqual([]);
  }, 300_000);
});
