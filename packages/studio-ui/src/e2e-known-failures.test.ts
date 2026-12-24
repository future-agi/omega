import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { filesLeftOut, leftOut, type KnownFailure } from "../e2e/known-failures.js";

const E2E = new URL("../e2e/", import.meta.url);
const KNOWN = JSON.parse(readFileSync(new URL("known-failures.json", E2E), "utf8")) as Record<
  string,
  readonly KnownFailure[]
>;

it("each file that e2e/known-failures.json names exists, so the browser run leaves out only what it names", () => {
  const missing = Object.keys(KNOWN).filter(
    (file) => !existsSync(fileURLToPath(new URL(file, E2E))),
  );
  expect(missing).toEqual([]);
});

it("each entry of e2e/known-failures.json says why its tests fail and names a day it ends", () => {
  const bad = Object.entries(KNOWN).flatMap(([file, entries]) =>
    entries
      .filter(
        ({ tests, reason, until }) =>
          tests.length === 0 ||
          reason.trim().length < 20 ||
          !/^\d{4}-\d{2}-\d{2}$/u.test(until) ||
          Number.isNaN(Date.parse(`${until}T00:00:00Z`)),
      )
      .map((entry) => `${file}: ${JSON.stringify(entry)}`),
  );
  expect(bad).toEqual([]);
  expect(Object.values(KNOWN).every((entries) => entries.length > 0)).toBe(true);
});

it("a test is left out up to and with the last day of its entry, and runs again on the day after", () => {
  for (const [file, entries] of Object.entries(KNOWN)) {
    for (const { tests, until } of entries) {
      const name = tests === "all" ? "any test" : (tests[0] ?? "");
      const next = new Date(Date.parse(`${until}T00:00:00Z`) + 86_400_000).toISOString();
      expect(leftOut(file, name, until), `${file} on ${until}`).toBe(true);
      expect(leftOut(file, name, next.slice(0, 10)), `${file} after ${until}`).toBe(false);
      if (tests === "all") expect(filesLeftOut(until)).toContain(file);
    }
  }
  expect(filesLeftOut("9999-12-31")).toEqual([]);
});
