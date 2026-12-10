import { describe, expect, it } from "vitest";
import { classifyJsonDocumentPrefix } from "./json-document-prefix.js";

/** Deterministic generator: the same documents on every run. */
function generator(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

function randomValue(rnd: () => number, depth: number): unknown {
  const roll = rnd();
  if (depth > 3 || roll < 0.3) {
    const kind = rnd();
    if (kind < 0.2) return null;
    if (kind < 0.4) return rnd() < 0.5;
    if (kind < 0.7) return (rnd() - 0.5) * 10 ** Math.floor(rnd() * 8);
    return "s\"\\\néx|".slice(0, Math.floor(rnd() * 9));
  }
  if (roll < 0.65) return Array.from({ length: Math.floor(rnd() * 4) }, () => randomValue(rnd, depth + 1));
  return Object.fromEntries(
    Array.from({ length: Math.floor(rnd() * 4) }, (_unused, index) => [`k${index}"\\`, randomValue(rnd, depth + 1)]),
  );
}

describe("classifyJsonDocumentPrefix", () => {
  it("reads prose that starts with a bracket as not-json within a few characters", () => {
    expect(classifyJsonDocumentPrefix("[1] Smith et al.")).toBe("not-json");
    expect(classifyJsonDocumentPrefix("[docs](https://example.com)")).toBe("not-json");
    expect(classifyJsonDocumentPrefix("{name} placeholder")).toBe("not-json");
    expect(classifyJsonDocumentPrefix("plain answer")).toBe("not-json");
    expect(classifyJsonDocumentPrefix("   ")).toBe("not-json");
  });

  it("every proper prefix of a serialized document is incomplete and the whole is complete", () => {
    const rnd = generator(7);
    for (let n = 0; n < 300; n += 1) {
      const text = JSON.stringify(rnd() < 0.5 ? [randomValue(rnd, 0)] : { a: randomValue(rnd, 0) }, null, rnd() < 0.5 ? 2 : undefined);
      expect(classifyJsonDocumentPrefix(text), text).toBe("complete");
      for (let end = 1; end < text.length; end += 1) {
        expect(classifyJsonDocumentPrefix(text.slice(0, end)), text.slice(0, end)).toBe("incomplete");
      }
    }
  });

  it("calls a single-character mutation complete exactly when JSON.parse accepts it", () => {
    const rnd = generator(11);
    const alphabet = "{}[],:\"\\ 0123456789.eE+-tfnulasx\n";
    let compared = 0;
    for (let n = 0; n < 300; n += 1) {
      const text = JSON.stringify({ a: randomValue(rnd, 0) });
      for (let m = 0; m < 5; m += 1) {
        const at = Math.floor(rnd() * text.length);
        const mutated = text.slice(0, at) + alphabet[Math.floor(rnd() * alphabet.length)] + text.slice(at + (rnd() < 0.5 ? 1 : 0));
        if (!/^\s*[[{]/u.test(mutated)) continue;
        let parses = true;
        try { JSON.parse(mutated); } catch { parses = false; }
        expect(classifyJsonDocumentPrefix(mutated) === "complete", mutated).toBe(parses);
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(1000);
  });
});
