/**
 * Options that no search path reads must say so to the compiler, not only in prose: a `@deprecated` tag makes
 * editors strike the option through and lets lint flag callers, so nobody sets a knob that does nothing.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const typesSource = readFileSync(new URL("./types.ts", import.meta.url), "utf8");

function jsDocBefore(member: string): string {
  const at = typesSource.indexOf(`readonly ${member}?:`);
  expect(at, `${member} is declared`).toBeGreaterThan(-1);
  const close = typesSource.lastIndexOf("*/", at);
  const open = typesSource.lastIndexOf("/**", close);
  return typesSource.slice(open, close + 2);
}

describe("inert MemoryRetrievalPolicy options are deprecated", () => {
  it("legInterleave carries @deprecated and points at interleaveRankings", () => {
    const doc = jsDocBefore("legInterleave");
    expect(doc).toMatch(/@deprecated/);
    expect(doc).toMatch(/interleaveRankings/);
  });
});
