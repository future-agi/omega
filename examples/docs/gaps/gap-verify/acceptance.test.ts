// verifyAcceptance runs every constraint, collects every violation, and passes only when none failed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { acceptanceFeedback, verifyAcceptance } from "@omega/core";
import { main } from "./acceptance.ts";

export const EXPECTED = [
  "accepted: false",
  "DELIVERABLE REJECTED by the executed acceptance gate — fix EACH of these and re-verify before finalizing:\n" +
    "  • weight (kg)=1200 is outside the plausible range [0.1, 70] — the method/units are likely wrong " +
    "(e.g. a conversion was not applied)\n" +
    "  • label names a postcode: FAILED — grep exit 1"
];

test("an implausible weight and a failed command are both reported", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.violations.length, 2, "the cost in range adds no violation");
});

test("a missing value, and a check that throws, are violations; nothing failing is accepted", async () => {
  const result = await verifyAcceptance({ parcel: {} }, [
    { kind: "range", path: "parcel.weightKg", min: 0.1, max: 70 },
    { kind: "command", label: "renders", run: async () => { throw new Error("no printer"); } }
  ]);
  assert.deepEqual(result.violations, [
    "parcel.weightKg: missing or non-numeric (got undefined) — expected a number in [0.1, 70]",
    "renders: FAILED — check threw: no printer"
  ]);
  const ok = await verifyAcceptance({ parcel: { weightKg: "2.5" } }, [
    { kind: "range", path: "parcel.weightKg", min: 0.1, max: 70 }
  ]);
  assert.deepEqual(ok, { accepted: true, violations: [] }, "a numeric string is read as a number");
  assert.equal(acceptanceFeedback(ok), "");
  const zeroes = await verifyAcceptance({ a: null, b: "", c: [] }, ["a", "b", "c"].map((path) =>
    ({ kind: "range" as const, path, min: 0, max: 1 })));
  assert.equal(zeroes.accepted, false, "null, an empty string and [] are rejected instead of coercing to 0");
  assert.equal(zeroes.violations.length, 3);
  const text = await verifyAcceptance({ a: "heavy" }, [{ kind: "range", path: "a", min: 0, max: 1 }]);
  assert.deepEqual(text.violations, ['a: missing or non-numeric (got "heavy") — expected a number in [0, 1]']);
});
