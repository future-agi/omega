import { afterAll, describe, expect, it } from "vitest";

import { advanceConsoleValueWait, redactPageLogConsoleRecord, type ConsoleValueWait } from "./page-logs.js";
import { loadPinnedOracle, type OracleRedactor } from "./page-logs-r19-oracles.test-support.js";

/**
 * Round 11 repair (W3b): the redactor never withholds less than the round 10 redactor (1e5b3da2) for any input. The oracle is the round 10 source,
 * stored in `test/fixtures/page-logs-r10-source.json` (a copy of that file at the round 10 head) with its helpers, pinned by sha256 and imported (see page-logs-r19-oracles.test-support.ts).
 * The markers are synthetic: `QZ9TOKEN` and `QZ9OSC`.
 */
// Round 12c: the oracle is pinned. Its source and both helpers it imports (credential-safe-url, own-fields) are loaded from fixtures whose sha256 is checked
// against the round 10 blob sums, so `./credential-safe-url.js` and `./own-fields.js` resolve to round 10's helpers, never to HEAD's.
const oracle = await loadPinnedOracle("r10");
const r10 = oracle.module;
afterAll(() => oracle.dispose());

const OSC = "\x1b]0;QZ9OSC\x07";
const OSC_OPEN = "\x1b]0;QZ9OSC";
const MARKERS = ["QZ9OSC", "QZ9TOKEN"];
const bs = (count: number): string => "\\".repeat(count);
const RUNS = [1, 2, 3, 4, 16, 17, 40];
const ESCAPES = ["n", "r", "t"];
const C0 = ["\x01", "\x02", "\x07", "\x08", "\x0b", "\x1f"];

/** HEAD withholds at least as much as round 10: every marker absent from round 10's kept text is absent from HEAD's, and a record that awaited still awaits. */
function noLess(input: string): void {
  const base = r10.redactPageLogConsoleRecord(input);
  const head = redactPageLogConsoleRecord(input);
  for (const marker of MARKERS) {
    if (!base.text.includes(marker)) expect(head.text, `${JSON.stringify(input)} kept ${marker} that round 10 withheld`).not.toContain(marker);
  }
  if (base.awaitsValue) expect(head.awaitsValue, `${JSON.stringify(input)} stopped awaiting`).toBe(true);
}

describe("round 11 repair A: a control character inside the scheme word", () => {
  for (const control of C0) {
    for (const split of [1, 2, 3, 4, 5]) {
      const word = `Bearer`.slice(0, split) + control + `Bearer`.slice(split);
      const text = `${word} ${bs(2)}n${OSC}tail`;
      it(JSON.stringify(text), () => noLess(text));
    }
  }
  it("the exact lens text", () => {
    const text = `Bea\x01rer ${bs(2)}n${OSC}tail`;
    expect(redactPageLogConsoleRecord(text).text).not.toContain("QZ9OSC");
  });
});

describe("round 11 repair B: Bearer, a control character, a blank, a backslash run and n/r/t, then an OSC", () => {
  for (const control of C0) {
    for (const run of RUNS) {
      for (const escape of ESCAPES) {
        const text = `Bearer${control} ${bs(run)}${escape}${OSC}tail`;
        it(JSON.stringify(text), () => noLess(text));
      }
    }
  }
  it("the exact fi-security shape", () => {
    for (const run of [2, 3, 4, 17]) expect(redactPageLogConsoleRecord(`Bearer\x01 ${bs(run)}n${OSC}tail`).text).not.toContain("QZ9OSC");
  });
});

/** The two calls of group C: `first`, then the OSC with a tail. Each call shows `[REDACTED]` when withheld, else the record's kept text. */
function nextRecordSequence(module: Pick<OracleRedactor, "advanceConsoleValueWait">, first: string): { withheld: boolean; text: string }[] {
  const state: ConsoleValueWait = { consoleAwaitingValue: undefined };
  return [first, `${OSC}tail`].map((text, index) => {
    const out = module.advanceConsoleValueWait(state, "log", text, index * 10);
    return { withheld: out.withheld, text: out.withheld ? "[REDACTED]" : out.record.text };
  });
}
/** The calls whose shown text holds a marker that round 10's shown text lacks. */
function nextRecordKeptMore(head: readonly { text: string }[], base: readonly { text: string }[]): string[] {
  return head.flatMap((call, index) => MARKERS.filter((marker) => call.text.includes(marker) && !base[index]!.text.includes(marker)).map((marker) => `record ${index} kept ${marker}`));
}
const nextRecordFirsts: string[] = [];

describe("round 11 repair C: the record ends at the OSC, or the OSC is in the next record", () => {
  for (const run of RUNS) {
    for (const escape of ESCAPES) {
      for (const tail of [OSC_OPEN, OSC, `${OSC_OPEN}\x1b\\`]) {
        const text = `Bearer\x01 ${bs(run)}${escape}${tail}`;
        it(JSON.stringify(text), () => noLess(text));
      }
      const first = `Bearer\x01 ${bs(run)}${escape}`;
      it(`next record: ${JSON.stringify(first)} then the OSC`, () => {
        // Round 12c (fi-security P3 d): the check reads the kept text each call shows (`record.text`, or `[REDACTED]` when withheld), not a field that does not exist.
        const head = nextRecordSequence({ advanceConsoleValueWait }, first);
        const base = nextRecordSequence(r10, first);
        base.forEach((was, index) => { if (was.withheld) expect(head[index]!.withheld, `record ${index}`).toBe(true); });
        expect(nextRecordKeptMore(head, base)).toEqual([]);
        expect(redactPageLogConsoleRecord(first).awaitsValue || head[1]!.withheld || !r10.redactPageLogConsoleRecord(first).awaitsValue).toBe(true);
      });
      nextRecordFirsts.push(first);
    }
  }
});

describe("round 12c: the next-record check of group C bites", () => {
  it("a redactor that never withholds keeps the OSC payload of a next record round 10 withheld, and the check reports it", () => {
    const never: Pick<OracleRedactor, "advanceConsoleValueWait"> = {
      advanceConsoleValueWait: (wait, type, text, now) => ({ ...advanceConsoleValueWait(wait, type, text, now), withheld: false }),
    };
    expect(nextRecordFirsts.length).toBe(RUNS.length * ESCAPES.length);
    const caught = nextRecordFirsts.filter((first) => nextRecordKeptMore(nextRecordSequence(never, first), nextRecordSequence(r10, first)).length > 0);
    expect(caught.length).toBeGreaterThan(0);
  });
});

describe("round 11 repair D: a long backslash run in the middle of a record", () => {
  for (const run of [17, 40, 1000]) {
    for (const escape of ESCAPES) {
      for (const prefix of ["Bearer", "x Bearer", "Authorization: Bearer", "Bearer\x01", "Bea\x01rer", "token=", "x Basic "]) {
        for (const text of [`${prefix}${bs(run)}${escape}QZ9TOKEN more text`, `${prefix} ${bs(run)}${escape}QZ9TOKEN more text`, `${prefix}${bs(run)}${escape}${OSC}QZ9TOKEN more text`, `${prefix} ${bs(run)}${escape}${OSC}QZ9TOKEN more text`]) {
          it(JSON.stringify(text.length > 120 ? `${text.slice(0, 60)}…(${text.length})` : text), () => {
            noLess(text);
            if (/bearer|basic/iu.test(prefix.replace(/\x01/gu, ""))) expect(redactPageLogConsoleRecord(text).text).not.toContain("QZ9TOKEN");
          });
        }
      }
    }
  }
});
