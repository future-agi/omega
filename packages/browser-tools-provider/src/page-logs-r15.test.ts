import { describe, expect, it } from "vitest";

import { redactPageLogConsoleRecord, redactPageLogConsoleText } from "./page-logs.js";

/** Round 15 of the console redactor. Every credential-looking value here is made up and carries the marker `QZ9`. */
const MARK = "QZ9";
const LONG_VALUE = "ghijklmnopqrstuv1234QZ9";

describe("round 15 item 3: a bare key or refresh value is read to the next blank, quote or backslash", () => {
  it("keeps no part of a value that holds a comma or a semicolon", () => {
    for (const record of [
      `key=abcDEF123,${LONG_VALUE}`, `key=abcDEF123;${LONG_VALUE}`, `refresh=abcDEF123,${LONG_VALUE}`, `refresh: abcDEF123;${LONG_VALUE}`,
      `key=abcDEF123)${LONG_VALUE}`, `key=abcDEF123&${LONG_VALUE}`, `key=abcDEF123<${LONG_VALUE}`,
    ]) {
      expect(redactPageLogConsoleText(record), record).not.toContain(MARK);
    }
  });
  it("still keeps a plain word value and the text after a value that ends at a blank", () => {
    expect(redactPageLogConsoleText("key=ArrowDown pressed")).toBe("key=ArrowDown pressed");
    expect(redactPageLogConsoleText("refresh=true done")).toBe("refresh=true done");
    expect(redactPageLogConsoleText("key=Enter,Escape")).toBe("key=Enter,Escape");
  });
});

describe("round 15 item 4: the cost of the bare key and the dotted key on adversarial input", () => {
  const shapes: Array<[string, (size: number) => string]> = [
    ["key= repeated", (size) => "key=".repeat(size / 4)],
    [".key repeated", (size) => "a.key".repeat(size / 5)],
    [".key= repeated", (size) => "a.key=".repeat(size / 6)],
    ["key: repeated with blanks", (size) => "key: ".repeat(size / 5)],
    ["refresh= repeated", (size) => "refresh=".repeat(size / 8)],
    ["256 blanks between a key and its separator", () => `key${" ".repeat(256)}=${"x".repeat(300)}`],
    ["256 blanks after the separator", () => `key=${" ".repeat(256)}${"x".repeat(300)}`],
    ["blanks and dots", (size) => `${" ".repeat(256)}.key${" ".repeat(256)}=`.repeat(size / 520)],
    ["a long value after a key", (size) => `key=${"aB3-".repeat(size / 4)}`],
    ["quotes and backslashes after a key", (size) => `key${"\\\"".repeat(size / 4)}=`],
  ];
  it("reads each record of every shape and size within a bound of wall time", () => {
    const slowest: string[] = [];
    for (const [label, build] of shapes) {
      for (const size of [520, 1040, 2080, 4160]) {
        const record = build(size);
        const started = performance.now();
        redactPageLogConsoleText(record);
        const elapsed = performance.now() - started;
        slowest.push(`${label} ${record.length}: ${elapsed.toFixed(1)} ms`);
        // A record is at most 4096 characters long when it is read; a generous bound that a pattern that backtracks would pass only by luck.
        expect(elapsed, `${label} at ${record.length} characters`).toBeLessThan(1500);
      }
    }
    process.stdout.write(`round 15 adversarial grid:\n${slowest.join("\n")}\n`);
  }, 120_000);
  it("grows no faster than the text: four times the text costs less than ten times the time", () => {
    for (const [label, build] of shapes) {
      const time = (size: number): number => {
        const record = build(size);
        let best = Infinity;
        for (let run = 0; run < 3; run += 1) {
          const started = performance.now();
          redactPageLogConsoleText(record);
          best = Math.min(best, performance.now() - started);
        }
        return best;
      };
      const small = Math.max(time(1040), 1);
      const large = time(4160);
      expect(large / small, label).toBeLessThan(10 + 40 / small);
    }
  }, 120_000);
});

describe("round 15 item 5: a letter that folds to the key word, and a long run after Bearer", () => {
  const VALUE = "QZ9abcDEF123ghijklmnop4567";
  it("reads `refreſh` (a long s) and a Kelvin sign in `key` as the key words", () => {
    for (const record of [`refreſh=${VALUE}`, `Key=${VALUE}`, `key=${VALUE}`.replace("key", "Key"), `opts refreſh: ${VALUE} tail`, `x Key = ${VALUE}`]) {
      expect(redactPageLogConsoleText(record), record).not.toContain(MARK);
    }
  });
  it("keeps the next record withheld after Bearer and a long run of closing quotes and brackets", () => {
    for (const count of [30, 32, 33, 40, 200, 1000]) {
      for (const closer of ["}", ")", "]", "\"", " ", "'"]) {
        const record = `Authorization: Bearer"${closer.repeat(count)}`;
        expect(redactPageLogConsoleRecord(record).awaitsValue, `${count} x ${JSON.stringify(closer)}`).toBe(true);
      }
    }
  });
  it("does not withhold after a long run of closers when the word before them is not Bearer", () => {
    expect(redactPageLogConsoleRecord(`carrier"${"}".repeat(200)}`).awaitsValue).toBe(false);
    expect(redactPageLogConsoleRecord(`Bearers"${"}".repeat(200)}`).awaitsValue).toBe(false);
  });
});
