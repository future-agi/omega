import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

const DOC = "docs/public-docs/get-started/migrate/memory-from-mem0-and-others.md";
const CHANGESET = ".changeset/memory-mem0-facade-default-recall.md";
const SOURCE = "packages/memory/src/compat/mem0.ts";

// A `{}` policy gives the store's own defaults: keyword scoring blended with vector scores when the store has an
// embedder or a vector source, keyword-only otherwise. It is not "keyword search" by itself.
describe("Mem0 facade retrieval docs", () => {
  it("RED5 the migration page does not call `retrieval: {}` or the old default keyword search", () => {
    const line = read(DOC).split("\n").find((row) => row.includes("Search uses the default agent recall store keys"));
    expect(line, "the page names the default recall keys").toBeDefined();
    expect(line).not.toMatch(/which is keyword search/);
    expect(line).toMatch(/embedder/);
    expect(line).toMatch(/vector/);
  });

  it("RED5 the changeset does not call the previous behaviour keyword search", () => {
    if (!existsSync(join(ROOT, CHANGESET))) return;
    const text = read(CHANGESET);
    expect(text).not.toMatch(/which meant keyword search/);
    expect(text).not.toMatch(/previous keyword search/);
    expect(text).toMatch(/embedder/);
  });

  it("RED5 the Mem0SearchOptions JSDoc does not call `{}` keyword search", () => {
    const text = read(SOURCE);
    expect(text).not.toMatch(/store's own defaults \(keyword search\)/);
    expect(text.replace(/\s*\n\s*\* ?/g, " ")).toMatch(/blended with vector scores/);
  });
});
