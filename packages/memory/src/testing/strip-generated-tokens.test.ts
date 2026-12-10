import { describe, expect, it } from "vitest";

import { withoutGeneratedTokens } from "./strip-generated-tokens.js";

describe("withoutGeneratedTokens", () => {
  it("a generated id, hash or timestamp that contains the literal no longer trips a short-literal check", () => {
    const id = "1adaf00d-7741-4a0b-8c0d-0134cafe5678";
    const text = JSON.stringify({ id, hash: "deadbeefcafe0134", at: "2026-11-19T10:00:00.000Z", content: "clean" });
    expect(text).toContain("ada");
    expect(text).toContain("7741");
    for (const literal of ["ada", "7741", "0134", "cafe", "2026"]) expect(withoutGeneratedTokens(text)).not.toContain(literal);
  });

  it("(control) the literal in a value position still fails the check", () => {
    const text = JSON.stringify({ id: "1adaf00d-7741-4a0b-8c0d-0134cafe5678", content: "contact ada at 7741" });
    expect(withoutGeneratedTokens(text)).toContain("ada");
    expect(withoutGeneratedTokens(text)).toContain("7741");
  });
});
