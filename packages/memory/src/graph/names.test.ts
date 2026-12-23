import { describe, expect, it } from "vitest";
import { normalizeEntityName } from "./extract.js";
import { createMemoryEntityResolver, resolutionTokens } from "./resolve.js";

describe("the name of a graph entity", () => {
  it("loses the punctuation around it and keeps the characters inside it", () => {
    expect(
      [
        "(Vega Cluster),",
        "src/app/config.ts.",
        "packages/core:",
        "...",
        "\u00abA\u00bb",
        " a  b!. ",
      ].map(normalizeEntityName),
    ).toEqual(["vega cluster", "src/app/config.ts", "packages/core", "", "a", "a b!"]);
    expect(resolutionTokens("The (Vega) cluster, at packages/core. !! \u00e9t\u00e9")).toEqual([
      "the",
      "vega",
      "cluster",
      "at",
      "packages/core.",
      "t",
    ]);
  });

  it("is found in every source that holds it, in the order they were indexed", () => {
    const resolver = createMemoryEntityResolver();
    const texts: [string, string][] = [
      ["s3", "the Vega cluster was drained"],
      ["s1", "a cluster without the name, near Vega"],
      ["s9", "vega cluster, then Vega Cluster again"],
      ["s2", "nothing here"],
      ["s0", "(Vega) cluster"],
    ];
    for (const [id, text] of texts) resolver.indexSource(id, text);
    const lexeme = {
      entityId: "e1",
      kind: "quoted" as const,
      normalizedName: "vega cluster",
      name: "Vega Cluster",
    };
    expect(resolver.resolveLexeme(lexeme).map(({ sourceId, at }) => [sourceId, at])).toEqual([
      ["s3", 1],
      ["s9", 0],
      ["s0", 0],
    ]);
  });

  it("is found the same way whether names share their first words, end inside each other, or are written twice", () => {
    let seed = 7;
    const next = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    const words = ["project", "vega", "cluster", "north", "one", "two"];
    const some = (count: number) =>
      Array.from({ length: count }, () => words[next(words.length)]).join(" ");
    for (let round = 0; round < 60; round += 1) {
      const resolver = createMemoryEntityResolver();
      const texts = Array.from(
        { length: 12 },
        (_, at) => [`s${(at * 7) % 12}`, some(next(14))] as const,
      );
      const lexemes = Array.from({ length: 40 }, (_, at) => ({
        entityId: `e${at}`,
        kind: "quoted" as const,
        normalizedName: some(1 + next(4)),
        name: `n${at}`,
      }));
      for (const [id, text] of texts) resolver.indexSource(id, text);
      for (const lexeme of lexemes) resolver.addLexeme(lexeme);
      const firstAt = (text: string, name: string) => {
        const held = resolutionTokens(text);
        const wanted = resolutionTokens(name);
        return held.findIndex((_, at) =>
          wanted.every((token, offset) => held[at + offset] === token),
        );
      };
      for (const [id, text] of texts) {
        // By position, and at one position in the order the names were admitted: a stable sort of the names.
        const wanted = lexemes
          .map(({ entityId, normalizedName }) => [entityId, firstAt(text, normalizedName)] as const)
          .filter(([, at]) => at >= 0)
          .sort((left, right) => left[1] - right[1]);
        expect(resolver.resolveSource(id).map(({ lexeme, at }) => [lexeme.entityId, at])).toEqual(
          wanted,
        );
      }
      for (const lexeme of lexemes) {
        const wanted = texts
          .map(([id, text]) => [id, firstAt(text, lexeme.normalizedName)] as const)
          .filter(([, at]) => at >= 0);
        expect(resolver.resolveLexeme(lexeme).map(({ sourceId, at }) => [sourceId, at])).toEqual(
          wanted,
        );
      }
    }
  });

  it("is found without trying every name that starts with the same word", () => {
    const resolver = createMemoryEntityResolver();
    const names = Array.from({ length: 5_000 }, (_, at) => ({
      entityId: `e${at}`,
      kind: "proper" as const,
      normalizedName: `project p${at}`,
      name: `Project P${at}`,
    }));
    for (let at = 0; at < names.length; at += 10)
      resolver.indexSource(
        `s${at}`,
        names
          .slice(at, at + 10)
          .map(({ name }) => name)
          .join(" and "),
      );
    for (const lexeme of names) resolver.addLexeme(lexeme);
    // One pass over a text as long as this per name and per source is what trying every name costs at least.
    costsLessThanReading("x".repeat(20_000), 5_000, () => {
      for (let at = 0; at < names.length; at += 10)
        expect(resolver.resolveSource(`s${at}`)).toHaveLength(10);
      expect(names.every((lexeme) => resolver.resolveLexeme(lexeme).length === 1)).toBe(true);
    });
  });

  it("is read in step with its length", () => {
    const long = `a${"!".repeat(200_000)}b`;
    const dots = `a${".".repeat(200_000)}b`;
    costsLessThanReading(long, 500, () =>
      expect(resolutionTokens(long)[0]).toHaveLength(long.length),
    );
    costsLessThanReading(long, 500, () =>
      expect(normalizeEntityName(long)).toHaveLength(long.length),
    );
    costsLessThanReading(dots, 500, () =>
      expect(normalizeEntityName(dots)).toHaveLength(dots.length),
    );
  });
});

/** Runs `work` and expects it to take less time than reading `text` one character at a time, `passes` times over. */
function costsLessThanReading(text: string, passes: number, work: () => unknown): void {
  let seen = 0;
  const readFrom = performance.now();
  for (let pass = 0; pass < passes; pass += 1)
    for (let at = 0; at < text.length; at += 1) seen += text.charCodeAt(at);
  const reading = performance.now() - readFrom;
  expect(seen).toBeGreaterThan(0);
  const workFrom = performance.now();
  work();
  expect(performance.now() - workFrom).toBeLessThan(reading);
}
