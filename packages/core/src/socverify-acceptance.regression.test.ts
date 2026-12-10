import { describe, expect, it } from "vitest";
import { verifyAcceptance, type AcceptanceConstraint } from "./acceptance-verifier.js";

const range: AcceptanceConstraint = { kind: "range", path: "count", min: 0, max: 10 };

describe("SOCVERIFY executed acceptance evidence", () => {
  it.each([null, false, true, "", "  ", "\n\t", [], [1]].map(count => ({ count })))("SV-G07 nonnumeric count $count is not evidence of a valid zero", async ({ count }) => {
    expect((await verifyAcceptance({ count }, [range])).accepted).toBe(false);
  });

  it.each(["0x5", "0b1", "0o7", "Infinity", "-Infinity", "1e999", "NaN", "5px"])("SV-G07 non-decimal count text %j is not numeric evidence", async count => {
    expect((await verifyAcceptance({ count }, [range])).accepted).toBe(false);
  });

  it.each([0, 1, 10, "5", " 5 ", "2.5", "+3", "1e1"])("SV-G07 a real numeric value %j retains compatibility", async count => {
    expect((await verifyAcceptance({ count }, [range])).accepted).toBe(true);
  });
});
