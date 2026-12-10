/**
 * The W3C header parsers against hostile input: a caller sends these headers before any authentication,
 * so a parse must take time linear in the header's length whatever it holds.
 *
 * Each case is a 1 MiB header built to hit one shape a regular expression can backtrack on: long runs of
 * spaces, tabs or a single grammar character placed inside a value, a key, a property or between
 * members. A linear parse of 1 MiB takes milliseconds; the quadratic trim these files once used took
 * about 2 s at 64 KiB, so at 1 MiB it would take minutes. The bound (1.5 s per call) leaves room for a
 * loaded machine and still fails a quadratic parser by two orders of magnitude.
 *
 * A reintroduced quadratic parse shows here as a test that runs for minutes, not as a quick red line: the
 * parse is synchronous, so vitest's timeout cannot interrupt it. A hang in this file is that regression,
 * not the infrastructure.
 */

import { describe, expect, it } from "vitest";
import { decodeBaggageValue, parseBaggage } from "./baggage.js";
import { extractTraceContext } from "./carrier.js";
import { trimOws } from "./ows.js";
import { parseTraceparent } from "./traceparent.js";
import { isTracestateKey, parseTracestate } from "./tracestate.js";

const SIZE = 1 << 20;
const BOUND_MS = 1_500;
const PARENT = `00-${"1".repeat(32)}-${"1".repeat(16)}-01`;

/** `n` copies of `unit`, cut to `n` characters. */
const run = (unit: string, n = SIZE): string => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

/** Runs that a backtracking pattern revisits: whitespace, and every character the grammars split on. */
const RUNS: Record<string, string> = {
  spaces: run(" "),
  tabs: run("\t"),
  "space-tab": run(" \t"),
  "space-x": run(" x"),
  equals: run("="),
  at: run("@"),
  percent: run("%"),
  semicolons: run(";"),
  commas: run(","),
  "lowercase letters": run("a"),
  digits: run("0")
};

function timed(label: string, parse: () => unknown): void {
  const start = performance.now();
  parse();
  const ms = performance.now() - start;
  expect(ms, `${label} took ${Math.round(ms)} ms on 1 MiB`).toBeLessThan(BOUND_MS);
}

describe("W3C header parsers on hostile input", () => {
  for (const [name, filler] of Object.entries(RUNS)) {
    it(`stay linear on a 1 MiB run of ${name} anywhere in the header`, () => {
      timed("traceparent, run after the value", () => parseTraceparent(`${PARENT}${filler}x`));
      timed("traceparent, run before the value", () => parseTraceparent(`x${filler}${PARENT}`));
      timed("traceparent, run alone", () => parseTraceparent(filler));
      timed("tracestate, run inside a value", () => parseTracestate(`a=${filler}x`));
      timed("tracestate, run inside a key", () => parseTracestate(`k${filler}x=1`));
      timed("tracestate, run between members", () => parseTracestate(`a=1${filler},b=2`));
      timed("tracestate, run as a second header", () => parseTracestate(["a=1", filler]));
      timed("baggage, run inside a key", () => parseBaggage(`k${filler}x=1`));
      timed("baggage, run inside a value", () => parseBaggage(`k=${filler}x`));
      timed("baggage, run inside a property", () => parseBaggage(`k=1;p${filler}x=2`));
      timed("baggage, run inside a property value", () => parseBaggage(`k=1;p=${filler}x`));
      timed("baggage value decode", () => decodeBaggageValue(filler));
      timed("tracestate key check", () => isTracestateKey(filler));
      timed("all three headers on one request", () =>
        extractTraceContext({ traceparent: `${PARENT}${filler}`, tracestate: `a=${filler}x`, baggage: `k${filler}x=1` })
      );
    });
  }

  it("reads a valid header that arrives with 1 MiB of spaces and tabs around it, and rejects one with them inside", () => {
    const pad = run(" \t", SIZE / 2);
    expect(parseTraceparent(`${pad}${PARENT}${pad}`)?.traceId).toBe("1".repeat(32));
    expect(parseTracestate(`${pad}a=1${pad},${pad}b=2${pad}`)).toEqual([{ key: "a", value: "1" }, { key: "b", value: "2" }]);
    expect(parseBaggage(`${pad}k${pad}=${pad}v${pad}`)).toEqual([{ key: "k", value: "v" }]);
    expect(parseTraceparent(`00-${"1".repeat(32)}-${pad}${"1".repeat(16)}-01`)).toBeUndefined();
    expect(parseTracestate(`a=1${pad}x`)).toBeUndefined();
    expect(parseBaggage(`k=1${pad}x`)).toEqual([]);
  });

  it("stops reading a tracestate at its 33rd member", () => {
    const many = Array.from({ length: 100_000 }, (_, index) => `k${index}=v`).join(",");
    timed("100,000 members", () => expect(parseTracestate(many)).toBeUndefined());
  });
});

describe("trimOws", () => {
  it("strips spaces and horizontal tabs at either end and nothing inside", () => {
    expect(trimOws(" \t a b \t ")).toBe("a b");
    expect(trimOws("\t\t")).toBe("");
    expect(trimOws("")).toBe("");
    const same = "a\t b";
    expect(trimOws(same)).toBe(same);
  });

  it("keeps the whitespace String.prototype.trim would also strip, so the grammar can reject it", () => {
    for (const edge of ["\r", "\n", "\f", "\v", " ", " ", "﻿"]) {
      expect(trimOws(`${edge}a${edge}`)).toBe(`${edge}a${edge}`);
      expect(parseTraceparent(`${PARENT}${edge}`)).toBeUndefined();
    }
  });
});

describe("decodeBaggageValue", () => {
  it("decodes escapes and keeps every other character, a surrogate pair whole and a lone surrogate as U+FFFD", () => {
    expect(decodeBaggageValue("a%20b%zz%4")).toBe("a b%zz%4");
    expect(decodeBaggageValue("%F0%9F%98%80 😀")).toBe("😀 😀");
    expect(decodeBaggageValue("x\ud800y%41")).toBe("x�yA");
    expect(decodeBaggageValue("%")).toBe("%");
    expect(decodeBaggageValue("%e2%82%AC")).toBe("€");
  });
});
