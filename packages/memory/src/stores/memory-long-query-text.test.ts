import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./memory.js";

/** An id such as `ticket_42` or `fact:abc` in a query, as the expression was written before. */
const BEFORE = /\b[\p{L}\p{N}]+[_:][\p{L}\p{N}_:\-]+\b/u;
/** The expression in memory.ts now, read from the file so that the two cannot drift apart. */
const NOW = ((): RegExp => {
  const source = readFileSync(new URL("./memory.ts", import.meta.url), "utf8");
  const found = [...source.matchAll(/\/(\[_:\]\(\?<=.+?)\/u\.test\(text\)/gu)];
  expect(found).toHaveLength(1);
  return new RegExp(found[0]![1]!, "u");
})();

const PIECES = [
  "a",
  "Z",
  "7",
  "_",
  ":",
  "-",
  " ",
  ".",
  "é",
  "ß",
  "日",
  "\u{1d49c}",
  "\u0301",
  "\ud835",
  "'",
  "\n",
  "ticket_42",
  "é_b",
  "aé:",
];

/** The same numbers on every run. */
function numbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("a query with a very long text", () => {
  it("recognizes an id in exactly the same texts as before", () => {
    const next = numbers(20261224);
    let withId = 0;
    for (let i = 0; i < 60_000; i += 1) {
      const length = 1 + Math.floor(next() * 14);
      const text = Array.from({ length }, () => PIECES[Math.floor(next() * PIECES.length)]!).join(
        "",
      );
      const before = BEFORE.test(text);
      if (before) withId += 1;
      if (NOW.test(text) !== before) expect.fail(`differs for ${JSON.stringify(text)}`);
    }
    // Both answers came up often, so the comparison says something.
    expect(withId).toBeGreaterThan(5_000);
    expect(withId).toBeLessThan(55_000);
  });

  it("recognizes it in every short text over the characters that matter", () => {
    const characters = ["a", "é", "_", ":", "-", " "];
    let texts = [""];
    for (let length = 1; length <= 6; length += 1) {
      texts = texts.flatMap((text) => characters.map((character) => text + character));
      for (const text of texts)
        if (NOW.test(text) !== BEFORE.test(text))
          expect.fail(`differs for ${JSON.stringify(text)}`);
    }
    expect(texts).toHaveLength(6 ** 6);
  });

  it.each([
    ["letters", ["a", "é", "日", "7", "ß", "Z"]],
    ["letters and separators", ["a", "é", "日", "_", ":", "-"]],
    ["separators", ["_", ":", "-", " "]],
    ["everything", PIECES],
  ])("is searched at once, made of %s", { timeout: 60_000 }, async (_name, pieces) => {
    const next = numbers(7);
    const text = Array.from(
      { length: 160_000 },
      () => pieces[Math.floor(next() * pieces.length)]!,
    ).join("");
    const store = new InMemoryMemoryStore();
    const started = performance.now();
    await store.search({
      text,
      scopes: ["workspace"],
      limit: 3,
      retrieval: { conversationFactValidity: "auto" },
    });
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
