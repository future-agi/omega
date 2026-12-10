import { describe, expect, it } from "vitest";
import { parseStudioInterruptResolveRequest } from "./index.js";

describe("per-call approval decisions", () => {
  it("parses per-call approval decisions and refuses a non-boolean one", () => {
    expect(parseStudioInterruptResolveRequest({ decision: "approve", calls: { a: true, b: false } }).calls).toEqual({ a: true, b: false });
    expect(() => parseStudioInterruptResolveRequest({ decision: "approve", calls: { a: "yes" } })).toThrow(/calls must be an object of true or false per call id/);
    expect(() => parseStudioInterruptResolveRequest({ decision: "approve", calls: {} })).toThrow(/calls must be an object of true or false per call id/);
  });
});
