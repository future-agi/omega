import { describe, expect, it, vi } from "vitest";

import * as ownFields from "./own-fields.js";
import { redactPageLogConsoleRecord, redactPageLogConsoleText } from "./page-logs.js";

/**
 * Round 14 of the console redactor: the cost of one record, and a record that ends with a lookalike `Bearer`. Every credential-looking value
 * here is made up and carries the marker `QZ9`.
 */
const MARK = "QZ9";

// Every regular-expression call of the redactor goes through own-fields.ts, which builds a guarded copy of the pattern on each call: that is where the
// time of a record goes, so the number of those calls measures the cost of a record and does not move with the load of the machine.
const calls = vi.hoisted(() => ({ count: 0 }));
vi.mock("./own-fields.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./own-fields.js")>();
  return {
    ...original,
    regExpExec: (...args: Parameters<typeof original.regExpExec>) => { calls.count += 1; return original.regExpExec(...args); },
    regExpReplace: (...args: Parameters<typeof original.regExpReplace>) => { calls.count += 1; return original.regExpReplace(...args); },
  };
});
void ownFields;

function stringifyTimes(text: string, depth: number): string {
  let out = text;
  for (let level = 0; level < depth; level += 1) out = JSON.stringify(out);
  return out;
}

/** The calls the grid made at round 11 (4fff675df), measured with this counter. */
const COUNT_AT_ROUND_11 = 1_034_000;

describe("round 14 item 1: the cost of one record", () => {
  // The work of the round 8 control grid (page-logs-r8.test.ts, item 6): 10,416 records, each read as written and, when it redacts, at depths 1 to 3.
  // Before round 12 the grid made COUNT_AT_ROUND_11 regular-expression calls; the bound allows 5% more.
  it("the control grid makes no more than 1.05 times the regular-expression calls it made before round 12", () => {
    const words = ["token", "password", "secret", "session", "api_key", "jwt", "cookie", "passwd", "credential", "Authorization", "signature", "pwd"];
    const separators = ["=", ": ", " ", " -> ", " => ", " is ", ">"];
    const controls = Array.from({ length: 32 }, (_unused, code) => code).filter((code) => code !== 0x0b).map((code) => String.fromCharCode(code));
    calls.count = 0;
    let rows = 0;
    let leaks = 0;
    for (const word of words) {
      for (const separator of separators) {
        for (const control of controls) {
          const records = [`${word}${control}${separator}${MARK} tail`, `${word}${control}[0m${separator}${MARK} tail`, `x${control}pw${separator}${MARK} tail`, `${control}${word}${separator}${MARK}`];
          for (const record of records) {
            rows += 1;
            if (redactPageLogConsoleText(record).includes(MARK)) continue;
            for (const depth of [1, 2, 3]) if (redactPageLogConsoleText(stringifyTimes(record, depth)).includes(MARK)) leaks += 1;
          }
        }
      }
    }
    process.stdout.write(`round 14 control grid: ${rows} rows, ${leaks} leaks, ${calls.count} regular-expression calls\n`);
    expect(rows).toBe(12 * 7 * 31 * 4);
    expect(leaks).toBe(0);
    expect(calls.count).toBeLessThanOrEqual(Math.floor(COUNT_AT_ROUND_11 * 1.05));
  }, 120_000);
});

describe("round 14 item 3: a lookalike Bearer at the end of a record", () => {
  const awaiting = (text: string): boolean => redactPageLogConsoleRecord(text).awaitsValue;
  it("withholds the next record after a Bearer written with Cyrillic, Greek or fullwidth lookalike letters", () => {
    for (const text of ["Authorization: Bеarer", "Authorization: Bеаrеr", "Authorization: Βearer", "Authorization: Ｂearer", "Authorization: Веаrеr", "authorization: bearer", "Bеarer \"", "{\"h\":\"Bеarer\"}"]) {
      expect(awaiting(text), text).toBe(true);
    }
  });
  it("keeps the rule narrow: a longer word, or a lookalike word that is not Bearer, does not withhold", () => {
    for (const text of ["Bеarers", "xBеarer", "Bеarer token", "Beаrd", "carrier"]) {
      expect(awaiting(text), text).toBe(false);
    }
  });
});
