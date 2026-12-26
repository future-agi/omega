import { describe, expect, it } from "vitest";
import { separatedRecallTokens } from "../lexical/search-tokens.js";
import { planMemoryRecallSearch } from "./memory.js";

// The joined tokens planMemoryRecallSearch reads came from this pattern before. It is kept here only as the oracle the
// scan is compared with; on a long run of letters or digits with nothing joined after it, it takes quadratic time.
const PREVIOUS_PATTERN = /[A-Za-z0-9]+(?:[-_.:][A-Za-z0-9]+)+/g;
const previousTokens = (text: string): string[] =>
  Array.from(text.matchAll(PREVIOUS_PATTERN), (match) => match[0]);

/** Every string of 0 to `maxLength` symbols drawn from `alphabet`. */
function* allStrings(alphabet: readonly string[], maxLength: number): Generator<string> {
  let layer = [""];
  yield "";
  for (let length = 1; length <= maxLength; length += 1) {
    const next: string[] = [];
    for (const prefix of layer) for (const symbol of alphabet) next.push(prefix + symbol);
    yield* next;
    layer = next;
  }
}

describe("separatedRecallTokens", () => {
  it("gives the previous pattern's tokens for every string of up to 7 characters over letters, digits, joiners and a space", () => {
    let compared = 0;
    const differ: string[] = [];
    for (const text of allStrings(["a", "0", "-", "_", ".", ":", " "], 7)) {
      compared += 1;
      if (
        JSON.stringify(separatedRecallTokens(text)) !== JSON.stringify(previousTokens(text)) &&
        differ.length < 5
      )
        differ.push(text);
    }
    expect(compared).toBe(960_800);
    expect(differ).toEqual([]);
  }, 30_000);

  it("keeps joined tokens in text order with repeats and drops a run with nothing joined to it", () => {
    expect(separatedRecallTokens("ab run-2024.04, sess_ab12:cd x- -y run-2024.04 Z")).toEqual([
      "run-2024.04",
      "sess_ab12:cd",
      "run-2024.04",
    ]);
    expect(separatedRecallTokens("a--b a.-b a.b.")).toEqual(["a.b"]);
    expect(separatedRecallTokens("plain words only")).toEqual([]);
  });

  it("reads a 100,000-character run with nothing joined after it within a second", () => {
    // "x", not a hex letter, so the run is not an opaque identifier and the plan keeps the whole text.
    const text = `${"x".repeat(100_000)}-`;
    const started = performance.now();
    expect(separatedRecallTokens(text)).toEqual([]);
    expect(planMemoryRecallSearch(text)).toEqual({ text });
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("planMemoryRecallSearch with the joined tokens", () => {
  it("plans the same lookups as before", () => {
    expect(planMemoryRecallSearch("look up sess_ab12cd34ef")).toEqual({
      text: "sess_ab12cd34ef",
      retrieval: { mode: "exact" },
    });
    expect(planMemoryRecallSearch("what did I say about run-2024.04")).toEqual({
      text: "what did I say about run-2024.04",
    });
    expect(planMemoryRecallSearch("compare sess_ab12cd34ef and job-9f8e7d6c5b")).toEqual({
      text: "compare sess_ab12cd34ef and job-9f8e7d6c5b",
    });
  });

  it("keeps a long identifier with no joiner, which the second pattern finds", () => {
    expect(planMemoryRecallSearch("find 0123456789abcdef please")).toEqual({
      text: "0123456789abcdef",
      retrieval: { mode: "exact" },
    });
  });

  it("keeps a long run joined by `_`, which only the joined tokens find", () => {
    // `\b` does not fall before the `_`, so `\b[A-Za-z0-9]{16,}\b` misses this run; only the joined token reaches the plan.
    expect(planMemoryRecallSearch("open abcdef0123456789_x now")).toEqual({
      text: "abcdef0123456789_x",
      retrieval: { mode: "exact" },
    });
  });
});
