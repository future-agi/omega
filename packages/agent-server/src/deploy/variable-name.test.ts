// The deploy wire's variable-name check reads character codes, not a RegExp method that code in the process could replace
// (no-proto-reads regexp-decision, R57-1). It must accept exactly what the two patterns it replaces accepted.
import { describe, expect, it } from "vitest";
import { isVariableName } from "./protocol.js";

const ANY_CASE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET = /^[A-Z_][A-Z0-9_]{0,127}$/;

const SAMPLES = [
  "", "A", "a", "_", "1", "A1", "a1", "_1", "1A", "LOG_LEVEL", "log_level", "Log-Level", "A B", "A.B", "A$", "É", "AÉ", "A\u0000",
  "OMEGA_X", "LD_PRELOAD", "__", "A".repeat(128), "A".repeat(129), "a".repeat(200), "_".repeat(128), "Z9_".repeat(42) + "Z9"
];

describe("isVariableName", () => {
  it("accepts what /^[A-Za-z_][A-Za-z0-9_]*$/ accepts, sample by sample", () => {
    for (const name of SAMPLES) expect(isVariableName(name), JSON.stringify(name)).toBe(ANY_CASE.test(name));
  });

  it("upper-case at most 128 accepts what /^[A-Z_][A-Z0-9_]{0,127}$/ accepts, sample by sample", () => {
    for (const name of SAMPLES) expect(isVariableName(name, true, 128), JSON.stringify(name)).toBe(SECRET.test(name));
  });

  it("calls no RegExp method: replacing RegExp.prototype.test does not change its answer", () => {
    const original = RegExp.prototype.test;
    try {
      RegExp.prototype.test = () => true;
      expect(isVariableName("1BAD")).toBe(false);
      expect(isVariableName("lower", true, 128)).toBe(false);
      RegExp.prototype.test = () => false;
      expect(isVariableName("GOOD_NAME", true, 128)).toBe(true);
    } finally {
      RegExp.prototype.test = original;
    }
  });
});
