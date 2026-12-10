import { describe, expect, it } from "vitest";

import { advanceConsoleValueWait, redactPageLogConsoleRecord, type ConsoleValueWait } from "./page-logs.js";

/**
 * Round 11 (W3): a run of backslashes before `n`, `r` or `t` after a credential word is one blank, whatever its length. Stringifying a console
 * argument doubles backslashes, so `Bearer\nTOKEN` arrives as `Bearer\\nTOKEN`. The marker is synthetic.
 */
const MARKER = "QZ9TOKEN";
const RUNS = [1, 2, 3, 4, 5, 8];
const ESCAPES = ["n", "r", "t"];
const backslashes = (count: number): string => "\\".repeat(count);

/** One prefix per key-pattern family; the escaped blank and the marker follow it. */
const PREFIXES = [
  "Bearer", "bearer", "BEARER", "Authorization: Bearer", "Authorization: Bearer ", "Basic", "authorization header Bearer",
  "token=", "token:", "access_token=", "password:", "passwd=", "secret:", "api_key=", "x-api-key:", "apiKey=", "client_secret=",
  "cookie=", "session=", "jwt=", "pass=", "otp=", "clientKey=", "otpCode=", "signature=", "credential:",
];

describe("round 11: a run of backslashes before an escape keeps no token in the same record", () => {
  for (const prefix of PREFIXES) {
    for (const run of RUNS) {
      for (const escape of ESCAPES) {
        const text = `x ${prefix}${backslashes(run)}${escape}${MARKER} tail`;
        it(`${JSON.stringify(text)}`, () => {
          expect(redactPageLogConsoleRecord(text).text).not.toContain(MARKER);
        });
      }
    }
  }
  it("the exact lens case", () => {
    expect(redactPageLogConsoleRecord("x Bearer\\\\nQZ9TOKEN tail").text).not.toContain(MARKER);
  });
  it("the marker is not redacted by accident in a record with no credential word", () => {
    expect(redactPageLogConsoleRecord(`x ${backslashes(2)}n${MARKER} tail`).text).toContain(MARKER);
  });
});

describe("round 11: a run of backslashes inside a value keeps no token", () => {
  for (const run of RUNS) {
    for (const escape of ESCAPES) {
      const texts = [
        `x token=Bearer${backslashes(run)}${escape}${MARKER} tail`,
        `x {"Authorization":"Bearer${backslashes(run)}${escape}${MARKER}"}`,
        `x Authorization: Bearer${backslashes(run)}${escape}${backslashes(run)}${escape}${MARKER} tail`,
        `x header Bearer${backslashes(run)}${escape}%20${backslashes(run)}${escape}${MARKER} tail`,
      ];
      for (const text of texts) it(`${JSON.stringify(text)}`, () => { expect(redactPageLogConsoleRecord(text).text).not.toContain(MARKER); });
    }
  }
});

/** The prefixes whose record awaits a value at the end of the record (only the credential scheme words do; a key with no value does not await at BASE either). */
const AWAITING_PREFIXES = PREFIXES.filter((prefix) => /bearer/iu.test(prefix));

describe("round 11: a record that ends after the blank awaits the value, and the next record is withheld", () => {
  for (const prefix of AWAITING_PREFIXES) {
    for (const run of RUNS) {
      for (const escape of ESCAPES) {
        const text = `x ${prefix}${backslashes(run)}${escape}`;
        it(`${JSON.stringify(text)}`, () => {
          const first = redactPageLogConsoleRecord(text);
          const state: ConsoleValueWait = { consoleAwaitingValue: undefined };
          const advanced = advanceConsoleValueWait(state, "log", text, 1000);
          expect(advanced.record.awaitsValue, "awaits").toBe(true);
          expect(first.awaitsValue).toBe(true);
          expect(advanceConsoleValueWait(state, "log", MARKER, 1100).withheld).toBe(true);
        });
      }
    }
  }
});

describe("round 11: a run longer than the bound fails closed", () => {
  it("40 backslashes and `n` after Bearer awaits", () => {
    const text = `x Bearer${backslashes(40)}n`;
    expect(redactPageLogConsoleRecord(text).awaitsValue).toBe(true);
    const state: ConsoleValueWait = { consoleAwaitingValue: undefined };
    advanceConsoleValueWait(state, "log", text, 1000);
    expect(advanceConsoleValueWait(state, "log", MARKER, 1100).withheld).toBe(true);
  });
  it("40 backslashes and `n` and the marker after Bearer keeps no token", () => {
    expect(redactPageLogConsoleRecord(`x Bearer${backslashes(40)}n${MARKER} tail`).text).not.toContain(MARKER);
  });
});
