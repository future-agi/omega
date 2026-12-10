import { describe, expect, it } from "vitest";
import * as support from "./benchmark-name-lint.test-support.js";

// Scope of the speaker-name lint: JSON and text fixtures under testdata/ or data/ folders, and test helpers that are not
// named *.test.ts, are scanned like test files. Names here are invented; the denylist enters through the test seam.

const hard = new Set([support.sha256Hex("mirabel")]);
const soft = new Set<string>();

type ScopeFn = (file: string) => boolean;
const inScope = (file: string): boolean => {
  const fn = (support as unknown as { inLintScope?: ScopeFn }).inLintScope;
  if (typeof fn !== "function") throw new Error("inLintScope is not exported by the lint support module");
  return fn(file);
};

describe("speaker-name lint scope", () => {
  it("scans JSON fixtures under testdata folders", () => {
    for (const file of [
      "packages/memory/src/eval/testdata/new-gold.json",
      "packages/memory/src/stores/testdata/bundle.json",
      "packages/memory/src/testdata/export.json"
    ]) expect(inScope(file), file).toBe(true);
  });

  it("scans files under data folders of any extension", () => {
    expect(inScope("packages/memory/src/data/model.ts")).toBe(true);
    expect(inScope("packages/memory/src/data/model.json")).toBe(true);
    expect(inScope("packages/memory/src/data/notes.txt")).toBe(true);
  });

  it("scans test helpers that are not named *.test.ts", () => {
    for (const file of [
      "packages/memory/src/testing/forge-embedder.ts",
      "packages/memory/src/backends/memory-pinecone-fake.ts",
      "packages/memory/src/eval/paired-test.ts",
      "packages/memory/src/eval/shared.test-support.ts"
    ]) expect(inScope(file), file).toBe(true);
  });

  it("keeps the sidecars and production sources out of scope", () => {
    expect(inScope("packages/memory/test-fixtures/benchmark-name-denylist.sums")).toBe(false);
    expect(inScope("packages/memory/test-fixtures/benchmark-name-allowlist.sums")).toBe(false);
    expect(inScope("packages/memory/src/stores/memory.ts")).toBe(false);
  });

  it("fails a testdata JSON fixture that carries a listed name in a value", () => {
    const body = JSON.stringify({ turns: [{ speaker: "Mirabel", text: "went to the market" }] });
    const verdict = support.checkFile("packages/memory/src/eval/testdata/new-gold.json", body, hard, soft, new Map());
    expect(verdict.failure).toMatch(/new-gold\.json: 1 denylisted/u);
  });

  it("fails a testdata JSON fixture that carries a listed name as an object key", () => {
    const body = JSON.stringify({ Mirabel: ["went to the market"] });
    const verdict = support.checkFile("packages/memory/src/eval/testdata/keyed.json", body, hard, soft, new Map());
    expect(verdict.failure).toMatch(/keyed\.json: 1 denylisted/u);
  });
});
